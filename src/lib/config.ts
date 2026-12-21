import * as I18n from '@iobroker/adapter-core/i18n';
import { isIP } from 'node:net';
import { isObject } from './guards';

/** Fields of every validated tablet row. */
interface DeviceBase {
    /** Object ID segment, unique case-insensitively */
    id: string;
    /** Display name, falls back to the ID */
    name: string;
}

/** A tablet the adapter polls over FreeKiosk's REST API. */
export interface RestDevice extends DeviceBase {
    /** How the tablet is reached */
    transport: 'rest';
    /** Hostname or IP address */
    host: string;
    /** REST port */
    port: number;
}

/** A tablet that connects to the built-in MQTT broker. */
export interface MqttDevice extends DeviceBase {
    /** How the tablet is reached */
    transport: 'mqtt';
    /** Second topic level in normal form (`normalizeTopicId`), unique */
    topicId: string;
}

/** One validated tablet row. */
export type DeviceConfig = RestDevice | MqttDevice;

export type Transport = DeviceConfig['transport'];

export const MAX_DEVICES = 50;
const DEFAULT_INTERVAL = 30;
/** Object ID segment of a tablet */
export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const RESERVED_IDS = new Set(['info']);
const HOST_MAX = 253;
const HOSTNAME_RE =
    /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const TOPIC_ID_MAX = 64;

/**
 * Printable, bounded form of an untrusted value for log lines and messages.
 *
 * @param value untrusted value
 */
export function printable(value: unknown): string {
    return String(value)
        .replace(/[^\x20-\x7e]/g, '?')
        .slice(0, 64);
}

/**
 * Normal form of an MQTT topic ID: lowercase, every character other than a-z, 0-9, _ and - as _.
 * The broker normalizes the topic level a tablet publishes under the same way, so the spelling of
 * FreeKiosk's device name (KFTRPWI, Wall Display) does not matter.
 *
 * @param value topic ID as configured or as received
 */
export function normalizeTopicId(value: string): string {
    return value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '_');
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function port(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
}

function interval(value: unknown, invalid: () => void): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        invalid();
        return DEFAULT_INTERVAL;
    }
    return Math.min(3600, Math.max(5, Math.round(value)));
}

function baseTopic(value: unknown): string | undefined {
    const topic = text(value);
    return topic && !/[+#]/.test(topic) && !topic.startsWith('/') && !topic.endsWith('/') ? topic : undefined;
}

export const PROBLEM_KEYS = [
    'problemMqttPort',
    'problemMqttBaseTopic',
    'problemMqttLogin',
    'problemInterval',
    'problemId',
    'problemNative',
    'problemTransport',
    'problemHost',
    'problemPort',
    'problemTopicLength',
    'problemDuplicateId',
    'problemDuplicateTopic',
    'problemLimit',
    'problemIdExists',
    'problemNotFound',
    'problemStopping',
    'problemDeleteFailed',
    'problemStartFailed',
    'problemBroker',
    'problemKeptCustom',
    'problemKeptCustomMore',
    'problemCommandInvalid',
    'problemOffline',
    'problemNotRunning',
    'problemNotAvailable',
    'problemStreamOff',
    'problemRemoteControl',
    'problemCommandFailed',
    'problemNoValue',
    'problemFailed',
    'problemApiKeyMissing',
    'problemApiKeyRejected',
    'problemStorageLow',
] as const;
export type ProblemKey = (typeof PROBLEM_KEYS)[number];

/** A message key with the arguments for its `%s` placeholders. */
export interface Problem {
    /** Key in admin/i18n/<lang>.json */
    key: ProblemKey;
    /** Values for the placeholders, in order */
    args: string[];
}

/**
 * Builds a problem.
 *
 * @param key message key
 * @param args values for the `%s` placeholders, in order
 */
export function problem(key: ProblemKey, ...args: (string | number)[]): Problem {
    return { key, args: args.map(String) };
}

/**
 * Translated text of a problem. `getTranslatedObject(key, ...args)` of adapter-core 3.4.3 puts only the
 * last argument in, and with no argument it returns an empty object for a text with `%s`. So it is
 * asked for the raw text (the argument `%s` replaces `%s` with itself) and the placeholders are filled
 * here. Needs `I18n.init()` first.
 *
 * @param p the problem
 */
export function translated(p: Problem): ioBroker.Translated {
    const result: Record<string, string> = {};
    for (const [lang, word] of Object.entries(I18n.getTranslatedObject(p.key, '%s'))) {
        let i = 0;
        // One pass, so a "%s" inside an argument stays; a function replacer keeps "$&" and similar literal.
        result[lang] = word.replace(/%s/g, () => p.args[i++] ?? '');
    }
    return result as ioBroker.Translated;
}

/**
 * English text of a problem, for the log.
 *
 * @param p the problem
 */
export function english(p: Problem): string {
    return translated(p).en;
}

/** Settings of one tablet, stored in its device object's `native`. */
export interface DeviceNative {
    /** Whether the tablet runs */
    enabled: boolean;
    /** How the tablet is reached */
    transport: string;
    /** REST host */
    host: string;
    /** REST port */
    port: number;
    /** MQTT topic ID */
    topicId: string;
}

/** Validated instance settings. */
export interface InstanceSettings {
    /** MQTT broker port */
    mqttPort: number;
    /** Root topic for all MQTT tablets */
    mqttBaseTopic: string;
    /** MQTT broker user */
    mqttUser: string;
    /** MQTT broker password */
    mqttPassword: string;
    /** REST poll interval in seconds */
    restInterval: number;
    /** API key for REST tablets, empty when unset */
    restApiKey: string;
    /** Why the broker may not start; unset when it may */
    mqttProblem?: Problem;
}

/**
 * Validates the instance settings (not the tablets).
 *
 * @param native The instance's native settings as read from the adapter object
 */
export function validateSettings(native: Record<string, unknown>): { settings: InstanceSettings; errors: Problem[] } {
    const errors: Problem[] = [];
    const mqttPort = port(native.mqttPort);
    const mqttBaseTopic = baseTopic(native.mqttBaseTopic);
    const mqttUser = text(native.mqttUser);
    const mqttPassword = typeof native.mqttPassword === 'string' ? native.mqttPassword : '';
    let mqttProblem: Problem | undefined;
    if (mqttPort === undefined) {
        mqttProblem = problem('problemMqttPort', printable(native.mqttPort));
    } else if (mqttBaseTopic === undefined) {
        mqttProblem = problem('problemMqttBaseTopic');
    } else if (!mqttUser || !mqttPassword) {
        mqttProblem = problem('problemMqttLogin');
    }
    const settings: InstanceSettings = {
        mqttPort: mqttPort ?? 1886,
        mqttBaseTopic: mqttBaseTopic ?? 'freekiosk',
        mqttUser,
        mqttPassword,
        restInterval: interval(native.restInterval, () =>
            errors.push(problem('problemInterval', printable(native.restInterval), DEFAULT_INTERVAL)),
        ),
        restApiKey: typeof native.restApiKey === 'string' ? native.restApiKey.trim() : '',
    };
    if (mqttProblem) {
        settings.mqttProblem = mqttProblem;
    }
    return { settings, errors };
}

const NAME_MAX = 64;

/**
 * Display name of a tablet: control characters removed, trimmed, at most 64 characters, the ID when
 * nothing is left. A translated name is read in `language`, then `en`.
 *
 * @param value `common.name` as stored
 * @param id object ID segment
 * @param language system language
 */
export function cleanName(value: unknown, id: string, language: string): string {
    const raw: unknown = isObject(value) ? (value[language] ?? value.en) : value;
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
    const stripped = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '') : '';
    return stripped.trim().slice(0, NAME_MAX).trim() || id;
}

/**
 * Whether a tablet runs; only an explicit `enabled: false` stops it.
 *
 * @param native the device object's native
 */
export function isEnabled(native: unknown): boolean {
    return !isObject(native) || native.enabled !== false;
}

/**
 * Validates one tablet, for the fields of its active transport only.
 *
 * @param id object ID segment
 * @param name display name
 * @param native the device object's native
 */
export function validateDevice(
    id: string,
    name: string,
    native: unknown,
): { device: DeviceConfig } | { problem: Problem } {
    if (!ID_RE.test(id) || RESERVED_IDS.has(id)) {
        return { problem: problem('problemId') };
    }
    if (!isObject(native)) {
        return { problem: problem('problemNative') };
    }
    if (native.transport === 'rest') {
        const host = text(native.host);
        // An IPv6 zone (fe80::1%wlan0) passes isIP, but no URL can be built from it.
        if (host.includes('%') || (!isIP(host) && !HOSTNAME_RE.test(host))) {
            return { problem: problem('problemHost') };
        }
        const restPort = port(native.port);
        if (restPort === undefined) {
            // A hand-edited object can hold any text here; it goes into the log.
            return { problem: problem('problemPort', printable(native.port)) };
        }
        return { device: { id, name, transport: 'rest', host, port: restPort } };
    }
    if (native.transport === 'mqtt') {
        const topicId = normalizeTopicId(text(native.topicId) || id);
        if (topicId.length > TOPIC_ID_MAX) {
            return { problem: problem('problemTopicLength', TOPIC_ID_MAX) };
        }
        return { device: { id, name, transport: 'mqtt', topicId } };
    }
    return { problem: problem('problemTransport') };
}

/**
 * A tablet's native as a device manager form sends it, in the stored form. The fields of the active
 * transport stay as entered for validateDevice to judge. The others only wait for a switch back: they
 * are stored with the right type and bounded, a port that is not valid as the stored port or 8080.
 *
 * @param id object ID segment, the default topic ID
 * @param form transport, host, port and topic ID as entered; other keys are ignored
 * @param enabled whether the tablet runs
 * @param storedPort port kept when the form sends no valid port and the transport is not REST
 */
export function formNative(
    id: string,
    form: Record<string, unknown>,
    enabled: boolean,
    storedPort?: unknown,
): Record<string, unknown> {
    const host = text(form.host);
    const topicId = normalizeTopicId(text(form.topicId) || id);
    const rest = form.transport === 'rest';
    return {
        enabled,
        transport: form.transport,
        host: rest ? host : host.slice(0, HOST_MAX),
        port: rest ? form.port : (port(form.port) ?? port(storedPort) ?? 8080),
        topicId: form.transport === 'mqtt' ? topicId : topicId.slice(0, TOPIC_ID_MAX),
    };
}

/** One device object as the Device Manager and the start see it. */
export interface TabletEntry {
    /** Object ID segment */
    id: string;
    /** Display name */
    name: string;
    /** The device object's native, unvalidated */
    native: unknown;
}

/** Outcome for one tablet. */
export interface TabletResult {
    /** Whether the tablet is switched on */
    enabled: boolean;
    /** Set when the tablet may run */
    device?: DeviceConfig;
    /** Set when it has a configuration error */
    problem?: Problem;
}

/**
 * Validates all tablets together. Duplicates and surplus tablets are errors of the later tablet in
 * ID order; a disabled tablet takes no part in the checks.
 *
 * @param entries every tablet
 * @param mqttProblem why the broker may not start, if so
 */
export function validateTablets(entries: TabletEntry[], mqttProblem: Problem | undefined): Map<string, TabletResult> {
    const results = new Map<string, TabletResult>();
    const ids = new Set<string>();
    const topics = new Set<string>();
    const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const { id, name, native } of sorted) {
        const enabled = isEnabled(native);
        const r = validateDevice(id, name, native);
        if (!enabled) {
            results.set(id, { enabled, ...r });
            continue;
        }
        if ('problem' in r) {
            results.set(id, { enabled, problem: r.problem });
            continue;
        }
        const { device } = r;
        let found: Problem | undefined;
        if (ids.has(id.toLowerCase())) {
            found = problem('problemDuplicateId', id);
        } else if (device.transport === 'mqtt' && topics.has(device.topicId)) {
            found = problem('problemDuplicateTopic', device.topicId);
        } else if (device.transport === 'mqtt' && mqttProblem) {
            found = mqttProblem;
        } else if (ids.size >= MAX_DEVICES) {
            found = problem('problemLimit', MAX_DEVICES);
        }
        if (found) {
            results.set(id, { enabled, problem: found });
            continue;
        }
        ids.add(id.toLowerCase());
        if (device.transport === 'mqtt') {
            topics.add(device.topicId);
        }
        results.set(id, { enabled, device });
    }
    return results;
}

/**
 * Whether a tablet may be added or saved next to the others.
 *
 * @param candidate the tablet as it would be stored
 * @param others every other tablet, disabled ones included
 * @param mqttProblem why the broker may not start, if so
 */
export function checkAction(
    candidate: TabletEntry,
    others: TabletEntry[],
    mqttProblem: Problem | undefined,
): Problem | undefined {
    const r = validateDevice(candidate.id, candidate.name, candidate.native);
    if ('problem' in r) {
        return r.problem;
    }
    if (others.length >= MAX_DEVICES) {
        return problem('problemLimit', MAX_DEVICES);
    }
    if (others.some(o => o.id.toLowerCase() === candidate.id.toLowerCase())) {
        return problem('problemDuplicateId', candidate.id);
    }
    if (r.device.transport === 'mqtt') {
        const topicId = r.device.topicId;
        const clash = others.some(
            o =>
                isObject(o.native) &&
                o.native.transport === 'mqtt' &&
                normalizeTopicId(text(o.native.topicId) || o.id) === topicId,
        );
        if (clash) {
            return problem('problemDuplicateTopic', topicId);
        }
        if (isEnabled(candidate.native) && mqttProblem) {
            return mqttProblem;
        }
    }
    return undefined;
}

/** Device objects to create from the 0.1.x table, and the rows that could not become one. */
export interface MigrationResult {
    /** Device objects to write */
    create: { id: string; name: string; native: Record<string, unknown> }[];
    /** Rows that are logged so they can be re-entered; no other keys, no secrets */
    rejected: { name: unknown; transport: unknown; host: unknown; port: unknown; topicId: unknown }[];
}

/**
 * Turns the 0.1.x device table into device objects.
 *
 * @param devices `native.devices` of the instance object
 * @returns undefined when it is not an array, i.e. already migrated
 */
export function migrationRows(devices: unknown): MigrationResult | undefined {
    if (!Array.isArray(devices)) {
        return undefined;
    }
    const result: MigrationResult = { create: [], rejected: [] };
    const ids = new Set<string>();
    for (const row of devices) {
        const id = isObject(row) ? text(row.id) : '';
        if (
            !isObject(row) ||
            !ID_RE.test(id) ||
            RESERVED_IDS.has(id) ||
            ids.has(id.toLowerCase()) ||
            ids.size >= MAX_DEVICES
        ) {
            const r = isObject(row) ? row : {};
            result.rejected.push({
                name: r.name,
                transport: r.transport,
                host: r.host,
                port: r.port,
                topicId: r.topicId,
            });
            continue;
        }
        ids.add(id.toLowerCase());
        result.create.push({
            id,
            name: cleanName(row.name, id, 'en'),
            native: {
                enabled: row.enabled !== false,
                transport: row.transport,
                host: row.host,
                port: row.port,
                topicId: normalizeTopicId(text(row.topicId) || id),
            },
        });
    }
    return result;
}
