import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as I18n from '@iobroker/adapter-core/i18n';
import { problem, type Problem } from './config';
import type { TabletView } from './deviceManager';
import { healthFindings, MAX_FINDINGS, readStorage, type TabletStatus } from './health';

before(() => I18n.init(join(__dirname, '..', '..', 'admin'), 'en'));

function view(name: string, enabled: boolean, p?: Problem): TabletView {
    return { id: name, name, native: {}, enabled, ...(p ? { problem: p } : {}) };
}

/**
 * Status of online tablets with the given free storage in MB of 1000 MB.
 *
 * @param free free MB per tablet ID
 */
function online(free: Record<string, number>): Map<string, TabletStatus> {
    return new Map(
        Object.entries(free).map(([id, availableMB]) => [
            id,
            { online: true, storage: { availableMB, totalMB: 1000 } },
        ]),
    );
}

describe('health findings', () => {
    it('is empty when no tablet exists or every tablet works', () => {
        expect(healthFindings([], new Map())).to.deep.equal([]);
        expect(healthFindings([view('Hall', true)], online({ Hall: 500 }))).to.deep.equal([]);
    });

    it('leaves out a disabled tablet even with a problem or low storage', () => {
        expect(healthFindings([view('Hall', false, problem('problemNative'))], new Map())).to.deep.equal([]);
        expect(healthFindings([view('Hall', false)], online({ Hall: 1 }))).to.deep.equal([]);
    });

    it('reports a rejected API key as a settings error with the card text in en and de', () => {
        const [f, ...rest] = healthFindings(
            [view('Hall', true, problem('problemApiKeyRejected')), view('Desk', true)],
            new Map(),
        );
        expect(rest).to.deep.equal([]);
        expect(f).to.include({ check: 'tabletNotWorking', severity: 'error', lens: 'config', subject: 'Hall' });
        expect(f.title.en).to.equal('Tablets that do not work');
        expect(f.title.de).to.equal('Tablets, die nicht funktionieren');
        expect(f.message.en).to.match(/^The tablet rejected the REST API key/);
        expect(f.message.de).to.match(/^Das Tablet hat den REST-API-Schlüssel abgelehnt/);
    });

    it('puts a failed start and a broker that does not run on the lens running', () => {
        const findings = healthFindings(
            [
                view('A', true, problem('problemStartFailed', 'EACCES')),
                view('B', true, problem('problemBroker', 'EADDRINUSE')),
            ],
            new Map(),
        );
        expect(findings.map(f => f.lens)).to.deep.equal(['running', 'running']);
        expect(findings[1].message.en).to.equal('MQTT broker not running: EADDRINUSE');
    });

    it('warns below 10 % free storage, not at 10 % exactly', () => {
        const findings = healthFindings([view('Low', true), view('Edge', true)], online({ Low: 99.9, Edge: 100 }));
        expect(findings).to.have.length(1);
        expect(findings[0]).to.include({ check: 'storageLow', severity: 'warning', lens: 'devices', subject: 'Low' });
        // 9.99 % is rounded down, so it never reads as the threshold.
        expect(findings[0].message.en).to.equal('Only 9 % of the storage is free (100 MB of 1000 MB)');
        expect(findings[0].message.de).to.equal('Nur 9 % des Speichers sind frei (100 MB von 1000 MB)');
        expect(findings[0].title.de).to.equal('Tablets mit wenig freiem Speicher');
    });

    it('warns about storage only while the tablet is online and has no problem', () => {
        const status = new Map<string, TabletStatus>([
            ['Off', { online: false, storage: { availableMB: 1, totalMB: 1000 } }],
            ['None', { online: true }],
        ]);
        expect(healthFindings([view('Off', true), view('None', true), view('Gone', true)], status)).to.deep.equal([]);
        const broken = healthFindings([view('Hall', true, problem('problemHost'))], online({ Hall: 1 }));
        expect(broken.map(f => f.check)).to.deep.equal(['tabletNotWorking']);
    });

    it(`cuts at ${MAX_FINDINGS} findings and keeps errors before warnings`, () => {
        const low = Array.from({ length: MAX_FINDINGS }, (_, i) => view(`L${i}`, true));
        const lowStatus = online(Object.fromEntries(low.map(v => [v.id, 1])));
        const findings = healthFindings([...low, view('Broken', true, problem('problemHost'))], lowStatus);
        expect(findings).to.have.length(MAX_FINDINGS);
        expect(findings[0].subject).to.equal('Broken');
        expect(findings.at(-1)?.subject).to.equal(`L${MAX_FINDINGS - 2}`);
    });
});

describe('readStorage', () => {
    it('reads the storage of the REST and the MQTT fixture', () => {
        const fixture = (f: string): unknown =>
            JSON.parse(readFileSync(join(__dirname, '..', '..', 'test', 'fixtures', f), 'utf8'));
        const rest = fixture('rest-status.json') as { data: unknown };
        expect(readStorage(rest.data)).to.deep.equal({ availableMB: 18044, totalMB: 24522 });
        expect(readStorage(fixture('mqtt-state.json'))).to.deep.equal({ availableMB: 20000, totalMB: 29000 });
    });

    it('accepts the boundaries 0 free and all free', () => {
        expect(readStorage({ storage: { availableMB: 0, totalMB: 10 } })).to.deep.equal({
            availableMB: 0,
            totalMB: 10,
        });
        expect(readStorage({ storage: { availableMB: 10, totalMB: 10 } })).to.deep.equal({
            availableMB: 10,
            totalMB: 10,
        });
    });

    for (const [label, raw] of [
        ['no object', null],
        ['no storage', {}],
        ['storage not an object', { storage: 5 }],
        ['total 0', { storage: { availableMB: 0, totalMB: 0 } }],
        ['total negative', { storage: { availableMB: 0, totalMB: -1 } }],
        ['total infinite', { storage: { availableMB: 1, totalMB: Infinity } }],
        ['available negative', { storage: { availableMB: -1, totalMB: 10 } }],
        ['available above total', { storage: { availableMB: 11, totalMB: 10 } }],
        ['available NaN', { storage: { availableMB: NaN, totalMB: 10 } }],
        ['values as strings', { storage: { availableMB: '1', totalMB: '10' } }],
    ] as const) {
        it(`ignores ${label}`, () => {
            expect(readStorage(raw)).to.equal(undefined);
        });
    }
});
