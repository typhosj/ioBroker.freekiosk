import { expect } from 'chai';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as I18n from '@iobroker/adapter-core/i18n';
import {
    PROBLEM_KEYS,
    checkAction,
    cleanName,
    english,
    formNative,
    isEnabled,
    migrationRows,
    normalizeTopicId,
    printable,
    problem,
    translated,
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

describe('formNative', () => {
    const rest = { transport: 'rest', host: ' 192.168.1.50 ', port: 8080, topicId: '' };
    const mqtt = { transport: 'mqtt', host: '', port: 8080, topicId: ' Wall Display ' };

    it('stores the active fields as entered, trimmed, the topic ID in normal form', () => {
        expect(formNative('hall', rest, true)).to.deep.equal({
            enabled: true,
            transport: 'rest',
            host: '192.168.1.50',
            port: 8080,
            topicId: 'hall',
        });
        expect(formNative('k', mqtt, false)).to.deep.equal({
            enabled: false,
            transport: 'mqtt',
            host: '',
            port: 8080,
            topicId: 'wall_display',
        });
    });

    it('ignores other keys of the form, such as name, ID and enabled', () => {
        const native = formNative('hall', { ...rest, name: 'x', id: 'y', _id: 'z', enabled: false }, true);
        expect(Object.keys(native).sort()).to.deep.equal(['enabled', 'host', 'port', 'topicId', 'transport']);
        expect(native.enabled).to.equal(true);
    });

    it('leaves an invalid active REST port and host for validateDevice to refuse', () => {
        for (const port of [0, 65536, 1.5, '8080', null, undefined, Number.NaN]) {
            const native = formNative('hall', { ...rest, port }, true);
            expect(native.port, String(port)).to.deep.equal(port); // deep: NaN equals NaN
            expect(keyOf(validateDevice('hall', 'Hall', native)), String(port)).to.equal('problemPort');
        }
        const long = formNative('hall', { ...rest, host: 'a'.repeat(300) }, true);
        expect(long.host).to.have.length(300);
        expect(keyOf(validateDevice('hall', 'Hall', long))).to.equal('problemHost');
    });

    it('leaves a too long active topic ID for validateDevice to refuse', () => {
        const native = formNative('k', { ...mqtt, topicId: 'x'.repeat(65) }, true);
        expect(native.topicId).to.have.length(65);
        expect(keyOf(validateDevice('k', 'K', native))).to.equal('problemTopicLength');
    });

    it('keeps a valid inactive port at its boundaries', () => {
        for (const port of [1, 65535]) {
            expect(formNative('k', { ...mqtt, port }, true, 9000).port).to.equal(port);
        }
    });

    it('stores an invalid inactive port as the stored port, else 8080', () => {
        for (const port of [0, 65536, 1.5, -1, '8080', null, undefined, Number.NaN, { a: 1 }]) {
            const label = JSON.stringify(port) ?? 'undefined';
            expect(formNative('k', { ...mqtt, port }, true, 9000).port, label).to.equal(9000);
            expect(formNative('k', { ...mqtt, port }, true).port, label).to.equal(8080);
            for (const stored of [0, 70000, '9000', null]) {
                expect(formNative('k', { ...mqtt, port }, true, stored).port, `${label}/${String(stored)}`).to.equal(
                    8080,
                );
            }
        }
    });

    it('bounds the inactive host and topic ID, and stores a host of another type as empty', () => {
        expect(formNative('k', { ...mqtt, host: 'a'.repeat(254) }, true).host).to.equal('a'.repeat(253));
        expect(formNative('k', { ...mqtt, host: 'a'.repeat(253) }, true).host).to.equal('a'.repeat(253));
        expect(formNative('k', { ...mqtt, host: 5 }, true).host).to.equal('');
        expect(formNative('hall', { ...rest, topicId: 'x'.repeat(65) }, true).topicId).to.equal('x'.repeat(64));
        expect(formNative('hall', { ...rest, topicId: 'x'.repeat(64) }, true).topicId).to.equal('x'.repeat(64));
        expect(formNative('hall', { ...rest, topicId: { a: 1 } }, true).topicId).to.equal('hall');
    });

    it('bounds both host and topic ID for an unknown transport, which validateDevice refuses', () => {
        const native = formNative('a', { transport: 'x', host: 'a'.repeat(300), topicId: 'x'.repeat(100) }, true);
        expect(native.host).to.have.length(253);
        expect(native.topicId).to.have.length(64);
        expect(keyOf(validateDevice('a', 'a', native))).to.equal('problemTransport');
    });
});

describe('printable', () => {
    it('replaces control and non-ASCII characters and caps at 64 characters', () => {
        expect(printable('a\nb\u0000ä')).to.equal('a?b??');
        expect(printable('x'.repeat(65))).to.equal('x'.repeat(64));
        expect(printable(8080)).to.equal('8080');
        expect(printable(undefined)).to.equal('undefined');
    });

    it('keeps a hand-edited port value out of the log as it is', () => {
        const r = validateDevice('a', 'a', { ...restNative, port: `1\nERROR forged line${'x'.repeat(100)}` });
        expect('problem' in r && r.problem.args[0]).to.equal(`1?ERROR forged line${'x'.repeat(45)}`);
        const s = validateSettings({ ...base, mqttPort: 'x\r\n'.repeat(40) });
        expect(s.settings.mqttProblem?.args[0])
            .to.have.length(64)
            .and.not.match(/[\r\n]/);
        const i = validateSettings({ ...base, restInterval: 'a\nb' });
        expect(i.errors[0].args[0]).to.equal('a?b');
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
        for (const p of [0, 65536, 1.5, '1886', undefined]) {
            expect(validateSettings({ ...ok, mqttPort: p }).settings.mqttProblem?.key, String(p)).to.equal(
                'problemMqttPort',
            );
        }
        expect(validateSettings({ ...ok, mqttPort: 65535 }).settings.mqttProblem).to.equal(undefined);
        for (const t of ['a/', '/a', '+', 'a#b', '', ' ']) {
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
        const cases: [unknown, number, number][] = [
            [4, 5, 0],
            [5, 5, 0],
            [3600, 3600, 0],
            [3601, 3600, 0],
            [12.6, 13, 0],
            [Number.POSITIVE_INFINITY, 30, 1],
            [Number.NaN, 30, 1],
            ['30', 30, 1],
            [undefined, 30, 1],
        ];
        for (const [value, expected, errorCount] of cases) {
            const { settings, errors } = validateSettings({ ...ok, restInterval: value });
            expect(settings.restInterval, String(value)).to.equal(expected);
            expect(errors, String(value)).to.have.length(errorCount);
        }
    });
    it('normalizes topic IDs to lowercase a-z, 0-9, _ and -', () => {
        expect(normalizeTopicId('KFTRPWI')).to.equal('kftrpwi');
        expect(normalizeTopicId(' lobby/x+y# ')).to.equal('lobby_x_y_');
        expect(normalizeTopicId('Küche')).to.equal('k_che');
        expect(normalizeTopicId('E-1')).to.equal('e-1');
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
    it('keeps a placeholder or replacement pattern inside an argument literal', () => {
        expect(translated(problem('problemCommandFailed', 'a%sb', 'timeout')).en).to.equal('a%sb failed: timeout');
        expect(english(problem('problemCommandFailed', '%s', "$& $'"))).to.equal("%s failed: $& $'");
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

describe('admin base topic validator', () => {
    const field = (
        JSON.parse(readFileSync(join(ADMIN, 'jsonConfig.json'), 'utf8')) as {
            items: { tabMqtt: { items: { mqttBaseTopic: { validator: string } } } };
        }
    ).items.tabMqtt.items.mqttBaseTopic;
    const code = field.validator;
    const admin = new Function('data', code.includes('return') ? code : `return ${code}`) as (d: unknown) => boolean;
    for (const topic of ['freekiosk', 'a/b', '', '  ', '+', 'a#', '/a', 'a/', ' x ']) {
        it(`agrees with validateSettings for "${topic}"`, () => {
            const refused = validateSettings({ ...base, mqttBaseTopic: topic }).settings.mqttProblem?.key;
            expect(admin({ mqttBaseTopic: topic }), topic).to.equal(refused !== 'problemMqttBaseTopic');
        });
    }
});
