import { expect } from 'chai';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as I18n from '@iobroker/adapter-core/i18n';
import {
    MAX_DEVICES,
    PROBLEM_KEYS,
    checkAction,
    cleanName,
    english,
    isEnabled,
    migrationRows,
    normalizeTopicId,
    problem,
    removedTablets,
    translated,
    validateConfig,
    validateDevice,
    validateSettings,
    validateTablets,
    type TabletEntry,
} from './config';

const ADMIN = join(__dirname, '..', '..', 'admin');
const restNative = { enabled: true, transport: 'rest', host: '192.168.1.50', port: 8080, topicId: 'hall' };
const mqttNative = { enabled: true, transport: 'mqtt', host: '', port: 8080, topicId: 'kitchen' };
const entry = (id: string, native: unknown, name = id): TabletEntry => ({ id, name, native });
const keyOf = (r: ReturnType<typeof validateDevice>): string | undefined =>
    'problem' in r ? r.problem.key : undefined;
before(() => I18n.init(ADMIN, 'en'));

const base = {
    mqttPort: 1886,
    mqttBaseTopic: 'freekiosk',
    mqttUser: 'iob',
    mqttPassword: 'pw',
    restInterval: 30,
    restApiKey: '',
};
const rest = {
    enabled: true,
    name: 'Hall',
    id: 'hall',
    transport: 'rest',
    host: '192.168.1.50',
    port: 8080,
    topicId: '',
};
const mqtt = { enabled: true, name: 'Kitchen', id: 'kitchen', transport: 'mqtt', host: '', port: 8080, topicId: '' };

function run(native: Record<string, unknown>): ReturnType<typeof validateConfig> {
    return validateConfig({ ...base, ...native });
}

describe('config', () => {
    it('accepts a REST and an MQTT tablet and defaults the topic id to the lowercased id', () => {
        const { config, errors } = run({ devices: [rest, { ...mqtt, id: 'Kitchen' }] });
        expect(errors).to.deep.equal([]);
        expect(config.devices).to.deep.equal([
            { id: 'hall', name: 'Hall', transport: 'rest', host: '192.168.1.50', port: 8080 },
            { id: 'Kitchen', name: 'Kitchen', transport: 'mqtt', topicId: 'kitchen' },
        ]);
    });

    it('skips disabled rows silently', () => {
        const { config, errors } = run({ devices: [{ ...rest, enabled: false }] });
        expect(config.devices).to.have.length(0);
        expect(errors).to.deep.equal([]);
    });

    it('rejects bad, reserved and duplicate ids', () => {
        const rows = [
            { ...rest, id: '' },
            { ...rest, id: 'a.b' },
            { ...rest, id: 'Küche' },
            { ...rest, id: 'x'.repeat(33) },
            { ...rest, id: 'info' },
            { ...rest, id: 'hall' },
            { ...rest, id: 'HALL' },
        ];
        const { config, errors } = run({ devices: rows });
        expect(config.devices.map(d => d.id)).to.deep.equal(['hall']);
        expect(errors).to.have.length(6);
        expect(errors.at(-1)).to.contain('duplicate');
    });

    it('validates REST host and port', () => {
        const rows = [
            { ...rest, id: 'a', host: 'http://tablet' },
            { ...rest, id: 'b', host: 'tablet/x' },
            { ...rest, id: 'c', host: '' },
            { ...rest, id: 'd', port: 0 },
            { ...rest, id: 'e', port: 65536 },
            { ...rest, id: 'f', port: Number.NaN },
            { ...rest, id: 'g', port: 1.5 },
            { ...rest, id: 'h', host: 'tablet-1.lan', port: 65535 },
            { ...rest, id: 'i', host: 'fe80::1', port: 1 },
            // isIP accepts a zone, but fetch cannot build a URL from it
            { ...rest, id: 'j', host: 'fe80::1%wlan0' },
        ];
        const { config, errors } = run({ devices: rows });
        expect(config.devices.map(d => d.id)).to.deep.equal(['h', 'i']);
        expect(errors).to.have.length(8);
    });

    it('normalizes MQTT topic ids to lowercase a-z, 0-9, _ and - and keeps them unique', () => {
        const rows = [
            { ...mqtt, id: 'a', topicId: 'KFTRPWI' },
            { ...mqtt, id: 'b', topicId: ' Wall Display ' },
            { ...mqtt, id: 'c', topicId: 'lobby/x+y#' },
            { ...mqtt, id: 'd', topicId: 'Küche' },
            { ...mqtt, id: 'E-1', topicId: '' },
            { ...mqtt, id: 'f', topicId: 'kftrpwi' },
        ];
        const { config, errors } = run({ devices: rows });
        expect(config.devices.map(d => (d.transport === 'mqtt' ? d.topicId : d.host))).to.deep.equal([
            'kftrpwi',
            'wall_display',
            'lobby_x_y_',
            'k_che',
            'e-1',
        ]);
        expect(errors).to.deep.equal(['Tablet "Kitchen" skipped: duplicate MQTT topic ID "kftrpwi"']);
        expect(normalizeTopicId(' Wall Display ')).to.equal('wall_display');
    });

    it('accepts a 64-character topic id and rejects 65 characters', () => {
        const rows = [
            { ...mqtt, id: 'a', topicId: 't'.repeat(64) },
            { ...mqtt, id: 'b', topicId: 'u'.repeat(65) },
        ];
        const { config, errors } = run({ devices: rows });
        expect(config.devices.map(d => d.id)).to.deep.equal(['a']);
        expect(errors).to.have.length(1);
        expect(errors[0]).to.contain('topic ID');
    });

    it('skips rows with an unknown or missing transport', () => {
        const { config, errors } = run({
            devices: [
                { ...rest, id: 'a', transport: 'http' },
                { ...rest, id: 'b', transport: undefined },
                { ...rest, id: 'c' },
            ],
        });
        expect(config.devices.map(d => d.id)).to.deep.equal(['c']);
        expect(errors).to.have.length(2);
        for (const message of errors) {
            expect(message).to.contain('transport must be REST or MQTT');
        }
    });

    it('skips MQTT tablets without broker credentials but keeps REST tablets', () => {
        const { config, errors } = run({ mqttUser: '', devices: [rest, mqtt] });
        expect(config.devices.map(d => d.id)).to.deep.equal(['hall']);
        expect(errors.join(' ')).to.contain('user and password');
    });

    it('skips MQTT tablets on an invalid broker port or base topic', () => {
        for (const bad of [
            { mqttPort: 0 },
            { mqttPort: 70000 },
            { mqttPort: '1886' },
            { mqttBaseTopic: '' },
            { mqttBaseTopic: '/fk' },
            { mqttBaseTopic: 'f+k' },
            { mqttBaseTopic: 'fk/' },
            { mqttBaseTopic: 'f#k' },
        ]) {
            const { config, errors } = run({ ...bad, devices: [mqtt] });
            expect(config.devices, JSON.stringify(bad)).to.have.length(0);
            expect(errors, JSON.stringify(bad)).to.have.length(1);
        }
    });

    it('clamps the REST interval and replaces invalid values with 30', () => {
        const cases: Array<[unknown, number, number]> = [
            [0, 5, 0],
            [4, 5, 0],
            [3601, 3600, 0],
            [12.6, 13, 0],
            [Number.POSITIVE_INFINITY, 30, 1],
            [Number.NaN, 30, 1],
            ['30', 30, 1],
            [undefined, 30, 1],
        ];
        for (const [value, expected, errorCount] of cases) {
            const { config, errors } = run({ restInterval: value, devices: [] });
            expect(config.restInterval, String(value)).to.equal(expected);
            expect(errors, String(value)).to.have.length(errorCount);
        }
    });

    it('uses only the first MAX_DEVICES rows', () => {
        const rows = Array.from({ length: MAX_DEVICES + 3 }, (_, i) => ({ ...rest, id: `t${i}` }));
        const { config, errors } = run({ devices: rows });
        expect(config.devices).to.have.length(MAX_DEVICES);
        expect(errors).to.have.length(1);
    });

    it('agrees with the validators of the admin page', () => {
        type Item = { validator?: string };
        const page = JSON.parse(readFileSync(join(__dirname, '../../admin/jsonConfig.json'), 'utf8')) as {
            items: {
                tabTablets: { items: { devices: { items: Item[] } } };
                tabMqtt: { items: Record<string, Item> };
            };
        };
        // jsonConfig runs a validator as a function body: `data` is the table row (or, outside the
        // table, the whole settings), `globalData` the whole settings, `arrayIndex` the row index.
        // Admin prepends `return` only when the text contains no `return` anywhere (admin 7.x,
        // ConfigGeneric: `c.includes('return') ? c : 'return ' + c`); the test does the same.
        type Check = (data: unknown, globalData: unknown, arrayIndex: number) => boolean;
        const body = (validator: string): string => (validator.includes('return') ? validator : `return ${validator}`);
        const compile = (items: Item[]): Check[] =>
            items
                .filter(item => item.validator)
                .map(item => new Function('data', 'globalData', 'arrayIndex', body(item.validator!)) as Check);
        const columnChecks = compile(page.items.tabTablets.items.devices.items);
        const fieldChecks = compile(Object.values(page.items.tabMqtt.items));
        expect(fieldChecks).to.have.length(3);
        const savable = (native: Record<string, unknown>): boolean => {
            const rows = native.devices as unknown[];
            return (
                fieldChecks.every(check => check(native, native, -1)) &&
                rows.every((row, index) => columnChecks.every(check => check(row, native, index)))
            );
        };
        const cases: Record<string, unknown>[] = [
            ...[
                '192.168.1.50',
                '::1',
                '2001:db8::1',
                '::ffff:192.168.1.5',
                '1::2::3',
                ':::',
                '12345::1',
                'g::1',
                '::1]/x[',
                '1.2.3.4:8080',
            ].map(host => ({ devices: [{ ...rest, host }] })),
            { devices: [rest, { ...rest, id: 'Hall' }] },
            { devices: [rest, { ...rest, id: 'HALL', enabled: false }] },
            { devices: [mqtt, { ...mqtt, id: 'other', topicId: 'kitchen' }] },
            { devices: [mqtt, { ...mqtt, id: 'other', topicId: 'Kitchen' }] },
            {
                devices: [
                    { ...mqtt, topicId: 'KFTRPWI' },
                    { ...mqtt, id: 'other', topicId: 'k f' },
                ],
            },
            {
                devices: [
                    { ...mqtt, topicId: 'K F' },
                    { ...mqtt, id: 'other', topicId: 'k/f' },
                ],
            },
            { devices: [{ ...mqtt, topicId: 'x'.repeat(65) }] },
            { devices: [mqtt, { ...rest, id: 'other', topicId: 'kitchen' }] },
            ...['', ' ', '/x', 'x/', 'a+b', 'a/#', 'home/tablets'].map(mqttBaseTopic => ({
                mqttBaseTopic,
                devices: [mqtt],
            })),
            { mqttBaseTopic: '#', devices: [rest] },
            { mqttUser: ' ', devices: [mqtt] },
            { mqttPassword: '', devices: [mqtt] },
            { mqttUser: '', mqttPassword: '', devices: [rest, { ...mqtt, enabled: false }] },
        ];
        for (const native of cases) {
            const full = { ...base, ...native };
            expect(savable(full), JSON.stringify(native)).to.equal(validateConfig(full).errors.length === 0);
        }
        const rows = [
            rest,
            { ...rest, id: 'a-b_C9' },
            { ...rest, id: 'info' },
            { ...rest, id: 'a b' },
            { ...rest, id: 'ä' },
            { ...rest, id: 'x'.repeat(33) },
            { ...rest, id: '' },
            { ...rest, host: 'tablet-1.lan' },
            { ...rest, host: 'fe80::1' },
            { ...rest, host: 'fe80::1%wlan0' },
            { ...rest, host: 'http://tablet' },
            { ...rest, host: 'tablet/x' },
            { ...rest, host: 'tab_let' },
            { ...rest, host: '' },
            mqtt,
            { ...mqtt, topicId: 'my_tablet' },
            { ...mqtt, topicId: 'a/b' },
            { ...mqtt, topicId: 'a b' },
            { ...mqtt, topicId: 'a+b' },
        ];
        for (const row of rows) {
            const runtime = run({ devices: [row] }).config.devices.length === 1;
            expect(savable({ ...base, devices: [row] }), JSON.stringify(row)).to.equal(runtime);
        }
    });

    it('treats a missing or broken device list as empty', () => {
        expect(run({ devices: undefined }).config.devices).to.deep.equal([]);
        expect(run({ devices: 'x' }).config.devices).to.deep.equal([]);
        const broken = run({ devices: [null, 7, 'x', [rest], rest] });
        expect(broken.config.devices.map(d => d.id)).to.deep.equal(['hall']);
        expect(broken.errors).to.deep.equal([]);
    });
});

describe('removedTablets', () => {
    it('names the tablets no row of the device table names any more', () => {
        const devices = [rest, mqtt];
        expect(removedTablets({ devices }, ['hall', 'kitchen', 'attic'])).to.deep.equal(['attic']);
        expect(removedTablets({ devices: [] }, ['hall'])).to.deep.equal(['hall']);
        expect(removedTablets({ devices }, [])).to.deep.equal([]);
    });

    it('keeps the tablets of disabled, invalid and surplus rows', () => {
        const devices = [
            { ...rest, enabled: false },
            { ...mqtt, host: 'http://x', transport: 'nonsense' },
            { ...rest, id: ' padded ' },
            ...Array.from({ length: MAX_DEVICES }, (_, i) => ({ ...rest, id: `t${i}` })),
            { ...rest, id: 'surplus' },
        ];
        expect(removedTablets({ devices }, ['hall', 'kitchen', 'padded', 't0', 'surplus'])).to.deep.equal([]);
    });

    it('compares object IDs exactly, so a renamed ID frees the old objects', () => {
        expect(removedTablets({ devices: [{ ...rest, id: 'Hall' }] }, ['hall', 'Hall'])).to.deep.equal(['hall']);
    });

    it('removes nothing while the device table cannot be read', () => {
        for (const devices of [undefined, null, 'x', 7, {}]) {
            expect(removedTablets({ devices }, ['hall']), JSON.stringify(devices)).to.deep.equal([]);
        }
        expect(removedTablets({ devices: [null, 7, 'x', { id: 5 }] }, ['hall'])).to.deep.equal(['hall']);
    });
});

describe('validateDevice', () => {
    it('accepts a valid REST tablet', () => {
        expect(validateDevice('hall', 'Hall', restNative)).to.deep.equal({
            device: { id: 'hall', name: 'Hall', transport: 'rest', host: '192.168.1.50', port: 8080 },
        });
    });

    it('accepts a valid MQTT tablet and normalizes the topic ID', () => {
        expect(validateDevice('k', 'K', { ...mqttNative, topicId: 'Wall Display' })).to.deep.equal({
            device: { id: 'k', name: 'K', transport: 'mqtt', topicId: 'wall_display' },
        });
        expect(validateDevice('Kit', 'K', { ...mqttNative, topicId: '' })).to.deep.equal({
            device: { id: 'Kit', name: 'K', transport: 'mqtt', topicId: normalizeTopicId('Kit') },
        });
    });

    const cases: [string, string, unknown, string | undefined][] = [
        ['port 0', 'a', { ...restNative, port: 0 }, 'problemPort'],
        ['port 1', 'a', { ...restNative, port: 1 }, undefined],
        ['port 65535', 'a', { ...restNative, port: 65535 }, undefined],
        ['port 65536', 'a', { ...restNative, port: 65536 }, 'problemPort'],
        ['port 1.5', 'a', { ...restNative, port: 1.5 }, 'problemPort'],
        ['port string', 'a', { ...restNative, port: '8080' }, 'problemPort'],
        ['port NaN', 'a', { ...restNative, port: NaN }, 'problemPort'],
        ['host scheme', 'a', { ...restNative, host: 'http://x' }, 'problemHost'],
        ['host path', 'a', { ...restNative, host: 'x/y' }, 'problemHost'],
        ['host empty', 'a', { ...restNative, host: '' }, 'problemHost'],
        ['host zone', 'a', { ...restNative, host: 'fe80::1%wlan0' }, 'problemHost'],
        ['host ipv6', 'a', { ...restNative, host: 'fe80::1' }, undefined],
        ['host name', 'a', { ...restNative, host: 'tablet-1.lan' }, undefined],
        ['id 32', 'x'.repeat(32), restNative, undefined],
        ['id 33', 'x'.repeat(33), restNative, 'problemId'],
        ['id info', 'info', restNative, 'problemId'],
        ['id dot', 'a.b', restNative, 'problemId'],
        ['id umlaut', 'Küche', restNative, 'problemId'],
        ['id empty', '', restNative, 'problemId'],
        ['topic 64', 'a', { ...mqttNative, topicId: 'x'.repeat(64) }, undefined],
        ['topic 65', 'a', { ...mqttNative, topicId: 'x'.repeat(65) }, 'problemTopicLength'],
        ['transport x', 'a', { ...restNative, transport: 'x' }, 'problemTransport'],
        ['native undefined', 'a', undefined, 'problemNative'],
        ['native null', 'a', null, 'problemNative'],
        ['native array', 'a', [], 'problemNative'],
        ['native string', 'a', 'x', 'problemNative'],
        ['REST with stale topic', 'a', { ...restNative, topicId: 'x'.repeat(100) }, undefined],
        ['MQTT with stale host and port', 'a', { ...mqttNative, host: 'http://bad', port: -1 }, undefined],
    ];
    for (const [name, id, native, key] of cases) {
        it(name, () => {
            expect(keyOf(validateDevice(id, id, native)), name).to.equal(key);
        });
    }

    it('passes 64 as argument of the topic length problem', () => {
        const r = validateDevice('a', 'a', { ...mqttNative, topicId: 'x'.repeat(65) });
        expect('problem' in r && r.problem.args).to.deep.equal(['64']);
    });
});

describe('cleanName', () => {
    it('cleans names', () => {
        expect(cleanName('  Hall  ', 'id', 'en')).to.equal('Hall');
        expect(cleanName('a\u0085b\u009fc', 'id', 'en')).to.equal('abc');
        expect(cleanName('a\u0000b\u001fc\u007f', 'id', 'en')).to.equal('abc');
        expect(cleanName('x'.repeat(64), 'id', 'en')).to.have.length(64);
        expect(cleanName('x'.repeat(65), 'id', 'en')).to.have.length(64);
    });
    it('falls back to the ID', () => {
        for (const v of ['', '   ', undefined, 42, { de: 'Flur' }]) {
            expect(cleanName(v, 'id', 'fr'), JSON.stringify(v)).to.equal('id');
        }
    });
    it('reads translated names', () => {
        expect(cleanName({ en: 'Hall', de: 'Flur' }, 'id', 'de')).to.equal('Flur');
        expect(cleanName({ en: 'Hall', de: 'Flur' }, 'id', 'fr')).to.equal('Hall');
    });
});

describe('isEnabled', () => {
    it('is false only for enabled: false', () => {
        expect(isEnabled({ enabled: false })).to.equal(false);
        for (const v of [{ enabled: true }, {}, undefined]) {
            expect(isEnabled(v)).to.equal(true);
        }
    });
});

describe('validateSettings', () => {
    const ok = { ...base };
    it('accepts valid settings', () => {
        const { settings, errors } = validateSettings(ok);
        expect(errors).to.deep.equal([]);
        expect(settings.mqttProblem).to.equal(undefined);
    });
    it('reports MQTT problems', () => {
        expect(validateSettings({ ...ok, mqttPort: 0 }).settings.mqttProblem?.key).to.equal('problemMqttPort');
        for (const t of ['a/', '+', '']) {
            expect(validateSettings({ ...ok, mqttBaseTopic: t }).settings.mqttProblem?.key, t).to.equal(
                'problemMqttBaseTopic',
            );
        }
        expect(validateSettings({ ...ok, mqttUser: '' }).settings.mqttProblem?.key).to.equal('problemMqttLogin');
        expect(validateSettings({ ...ok, mqttPassword: '' }).settings.mqttProblem?.key).to.equal('problemMqttLogin');
    });
    it('handles the poll interval', () => {
        const bad = validateSettings({ ...ok, restInterval: 'x' });
        expect(bad.errors.map(e => e.key)).to.deep.equal(['problemInterval']);
        expect(bad.settings.restInterval).to.equal(30);
        expect(validateSettings({ ...ok, restInterval: 1 }).settings.restInterval).to.equal(5);
        expect(validateSettings({ ...ok, restInterval: 99999 }).settings.restInterval).to.equal(3600);
    });
    it('trims the API key', () => {
        expect(validateSettings({ ...ok, restApiKey: ' k ' }).settings.restApiKey).to.equal('k');
    });
});

describe('validateTablets', () => {
    it('accepts two valid tablets', () => {
        const r = validateTablets([entry('a', restNative), entry('b', mqttNative)], undefined);
        expect(r.get('a')).to.include({ enabled: true });
        expect(r.get('a')?.device).to.exist;
        expect(r.get('b')?.device?.transport).to.equal('mqtt');
    });
    it('keeps disabled tablets out of duplicate checks', () => {
        const r = validateTablets([entry('a', { ...restNative, enabled: false }), entry('A', restNative)], undefined);
        expect(r.get('a')?.enabled).to.equal(false);
        expect(r.get('a')?.device).to.exist;
        expect(r.get('A')?.device).to.exist;
        const bad = validateTablets([entry('a', { ...restNative, enabled: false, port: 0 })], undefined);
        expect(bad.get('a')).to.include({ enabled: false });
        expect(bad.get('a')?.problem?.key).to.equal('problemPort');
    });
    it('gives the later ID in string order the duplicate ID problem', () => {
        const r = validateTablets([entry('hall', restNative), entry('Hall', restNative)], undefined);
        expect(r.get('Hall')?.device).to.exist;
        expect(r.get('hall')?.problem?.key).to.equal('problemDuplicateId');
    });
    it('gives the later MQTT tablet the duplicate topic problem', () => {
        const r = validateTablets(
            [entry('a', { ...mqttNative, topicId: 'Wall' }), entry('b', { ...mqttNative, topicId: 'wall' })],
            undefined,
        );
        expect(r.get('a')?.device).to.exist;
        expect(r.get('b')?.problem).to.deep.equal(problem('problemDuplicateTopic', 'wall'));
    });
    it('runs at most 50 valid tablets and invalid ones use no slot', () => {
        const entries = Array.from({ length: 51 }, (_, i) => entry(`t${String(i).padStart(2, '0')}`, restNative));
        const r = validateTablets(entries, undefined);
        expect(r.get('t50')?.problem).to.deep.equal(problem('problemLimit', '50'));
        expect([...r.values()].filter(t => t.device).length).to.equal(50);
        const withBad = validateTablets(
            [entry('a-bad', { ...restNative, port: 0 }), ...entries.slice(0, 50)],
            undefined,
        );
        expect([...withBad.values()].filter(t => t.device).length).to.equal(50);
    });
    it('applies mqttProblem to MQTT tablets only', () => {
        const mp = problem('problemMqttPort', '0');
        const r = validateTablets([entry('a', restNative), entry('b', mqttNative)], mp);
        expect(r.get('a')?.device).to.exist;
        expect(r.get('b')?.problem).to.equal(mp);
        expect(r.get('b')?.device).to.equal(undefined);
    });
    it('reports a broken native as an enabled tablet with a problem', () => {
        const r = validateTablets([entry('a', null)], undefined);
        expect(r.get('a')).to.deep.equal({ enabled: true, problem: problem('problemNative') });
    });
});

describe('checkAction', () => {
    const cand = entry('new', restNative);
    const others = (n: number): TabletEntry[] => Array.from({ length: n }, (_, i) => entry(`o${i}`, restNative));
    it('accepts a valid candidate', () => {
        expect(checkAction(cand, [], undefined)).to.equal(undefined);
        expect(checkAction(cand, others(49), undefined)).to.equal(undefined);
    });
    it('refuses an invalid candidate', () => {
        expect(checkAction(entry('new', { ...restNative, port: 0 }), [], undefined)?.key).to.equal('problemPort');
    });
    it('refuses the 51st tablet', () => {
        expect(checkAction(cand, others(50), undefined)?.key).to.equal('problemLimit');
    });
    it('refuses a duplicate ID regardless of case', () => {
        expect(checkAction(entry('hall', restNative), [entry('HALL', restNative)], undefined)?.key).to.equal(
            'problemDuplicateId',
        );
    });
    it('refuses a duplicate topic ID, even of a disabled tablet, but not a stale one', () => {
        const c = entry('new', mqttNative);
        expect(checkAction(c, [entry('o', { ...mqttNative, enabled: false })], undefined)?.key).to.equal(
            'problemDuplicateTopic',
        );
        expect(checkAction(c, [entry('o', restNative)], undefined)).to.equal(undefined);
        expect(
            checkAction(entry('new', restNative), [entry('o', { ...restNative, topicId: 'hall' })], undefined),
        ).to.equal(undefined);
    });
    it('applies mqttProblem to enabled MQTT candidates only', () => {
        const mp = problem('problemMqttLogin');
        expect(checkAction(entry('n', mqttNative), [], mp)).to.equal(mp);
        expect(checkAction(entry('n', { ...mqttNative, enabled: false }), [], mp)).to.equal(undefined);
        expect(checkAction(entry('n', restNative), [], mp)).to.equal(undefined);
    });
});

describe('migrationRows', () => {
    const row = {
        id: 'hall',
        name: 'Hall',
        enabled: true,
        transport: 'rest',
        host: '192.168.1.50',
        port: 8080,
        topicId: '',
    };
    it('returns undefined when devices is not an array', () => {
        for (const v of [undefined, null, {}, 'x']) {
            expect(migrationRows(v), JSON.stringify(v)).to.equal(undefined);
        }
    });
    it('handles an empty array', () => {
        expect(migrationRows([])).to.deep.equal({ create: [], rejected: [] });
    });
    it('creates a valid row', () => {
        expect(migrationRows([row])?.create[0]).to.deep.equal({
            id: 'hall',
            name: 'Hall',
            native: { enabled: true, transport: 'rest', host: '192.168.1.50', port: 8080, topicId: 'hall' },
        });
    });
    it('normalizes enabled and topic ID', () => {
        expect(migrationRows([{ ...row, enabled: false }])?.create[0].native.enabled).to.equal(false);
        const { enabled: _enabled, ...noEnabled } = row;
        expect(migrationRows([noEnabled])?.create[0].native.enabled).to.equal(true);
        expect(migrationRows([{ ...row, topicId: 'Wall Display' }])?.create[0].native.topicId).to.equal('wall_display');
    });
    it('takes invalid fields over as they are', () => {
        const r = migrationRows([{ ...row, host: 'http://x', port: -1, transport: 'x' }]);
        expect(r?.create[0].native).to.include({ host: 'http://x', port: -1, transport: 'x' });
    });
    it('rejects unusable and duplicate rows', () => {
        const r = migrationRows([
            { ...row, id: '' },
            { ...row, id: 'info' },
            { ...row, id: 'a.b' },
            'x',
            row,
            { ...row, id: 'HALL' },
        ]);
        expect(r?.create.map(c => c.id)).to.deep.equal(['hall']);
        expect(r?.rejected).to.have.length(5);
    });
    it('creates at most 50 rows', () => {
        const rows = Array.from({ length: 51 }, (_, i) => ({ ...row, id: `t${i}` }));
        const r = migrationRows(rows);
        expect(r?.create).to.have.length(50);
        expect(r?.rejected).to.have.length(1);
    });
    it('reports only the five fields of a rejected row', () => {
        const r = migrationRows([{ ...row, id: '', secret: 's' }]);
        expect(r?.rejected[0]).to.deep.equal({
            name: 'Hall',
            transport: 'rest',
            host: '192.168.1.50',
            port: 8080,
            topicId: '',
        });
    });
});

describe('translated and english', () => {
    it('fills the placeholder', () => {
        expect(english(problem('problemPort', 0))).to.equal('Port "0" is invalid');
    });
    it('fills several placeholders in order', () => {
        expect(translated(problem('problemCommandFailed', 'reload', 'timeout')).en).to.equal('reload failed: timeout');
        const de = translated(problem('problemCommandFailed', 'reload', 'timeout')).de;
        expect(de).to.contain('reload').and.to.contain('timeout');
        expect(de).to.not.contain('%s');
    });
});

describe('i18n completeness', () => {
    const langs = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];
    const files = Object.fromEntries(
        langs.map(l => [
            l,
            JSON.parse(readFileSync(join(ADMIN, 'i18n', `${l}.json`), 'utf8')) as Record<string, string>,
        ]),
    );
    const count = (s: string): number => s.split('%s').length - 1;
    it('has every problem key in all languages with the same placeholders', () => {
        for (const key of PROBLEM_KEYS) {
            for (const l of langs) {
                expect(files[l][key], `${l}/${key}`).to.be.a('string');
                expect(count(files[l][key]), `${l}/${key}`).to.equal(count(files.en[key]));
            }
        }
    });
    it('has every key used by problem() or ui() in the sources', () => {
        const srcDir = join(__dirname, '..');
        const sources = readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).filter(
            f => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'),
        );
        for (const f of sources) {
            for (const m of readFileSync(join(srcDir, f), 'utf8').matchAll(/\b(?:problem|ui)\(\s*'([^']+)'/g)) {
                for (const l of langs) {
                    expect(files[l][m[1]], `${l}/${m[1]} used in ${f}`).to.be.a('string');
                }
            }
        }
    });
});
