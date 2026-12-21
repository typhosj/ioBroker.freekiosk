import * as utils from '@iobroker/adapter-core';
import * as I18n from '@iobroker/adapter-core/i18n';
import * as path from 'node:path';
import { Broker } from './lib/broker';
import { buildCommand, type ImageKind } from './lib/commands';
import {
    checkAction,
    cleanName,
    english,
    formNative,
    ID_RE,
    isEnabled,
    migrationRows,
    problem,
    validateDevice,
    validateSettings,
    validateTablets,
    type DeviceConfig,
    type InstanceSettings,
    type MigrationResult,
    type Problem,
    type RestDevice,
    type TabletEntry,
    type Transport,
} from './lib/config';
import { isObject } from './lib/guards';
import { FreekioskDeviceManager, type TabletHost, type TabletView } from './lib/deviceManager';
import { healthFindings, readStorage, type Storage } from './lib/health';
import { CHANNELS, REPLACED_STATES, hasCustom, mqttOnlyIds, statesFor, type StateDef } from './lib/objects';
import { Poller } from './lib/poller';
import { fetchImage, fetchStatus, HttpError, sendRest, type RestTarget } from './lib/rest';
import { latestOnly } from './lib/latest';
import { mapStatus } from './lib/status';
import { registerUsedResource } from './lib/usedResources';

interface Tablet {
    config: DeviceConfig;
    online: boolean;
    failLogged: boolean;
    /** Set by stopTablet; late status, image and command results of a stopped tablet are dropped */
    stopped: boolean;
    /** Aborts the tablet's in-flight requests when it stops */
    abort: AbortController;
    poller?: Poller;
    submitStatus: (raw: unknown) => void;
    /** One write per image kind in flight, the newest image waiting (MQTT tablets push them unasked) */
    submitImage: Partial<Record<ImageKind, (data: Buffer) => void>>;
    /** REST: one download per image kind in flight, one more requested download waiting */
    requestImage: Partial<Record<ImageKind, () => void>>;
    /** Storage from the last status that had a valid one, for admin's page "Health" */
    storage?: Storage;
}

/** States listed in a refused delete */
const CUSTOM_LISTED = 10;

function describeError(err: unknown): string {
    if (!(err instanceof Error)) {
        return String(err);
    }
    const cause: unknown = err.cause;
    const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
    return typeof code === 'string' ? `${err.message} (${code})` : err.message;
}

/**
 * Why a sent command failed.
 *
 * @param stateId command ID below the tablet
 * @param err the error of the request
 */
function commandProblem(stateId: string, err: unknown): Problem {
    return err instanceof HttpError && err.status === 403
        ? problem('problemRemoteControl', stateId)
        : problem('problemCommandFailed', stateId, describeError(err));
}

/**
 * The states that take commands, subscribed while a tablet runs.
 *
 * @param transport the tablet's transport
 */
function commandStates(transport: Transport): StateDef[] {
    return statesFor(transport).filter(s => s.write);
}

function commonOf(def: StateDef): ioBroker.StateCommon {
    const common: ioBroker.StateCommon = {
        name: def.name,
        type: def.type,
        role: def.role,
        read: def.read,
        write: def.write,
    };
    if (def.unit !== undefined) {
        common.unit = def.unit;
    }
    if (def.min !== undefined) {
        common.min = def.min;
    }
    if (def.max !== undefined) {
        common.max = def.max;
    }
    return common;
}

class Freekiosk extends utils.Adapter implements TabletHost {
    /** System language, for translated names */
    public language: ioBroker.Languages = 'en';
    // Replaced in onReady; the defaults carry an MQTT problem, so no broker starts before.
    private settings: InstanceSettings = validateSettings({}).settings;
    private readonly tablets = new Map<string, Tablet>();
    private readonly byTopic = new Map<string, Tablet>();
    /** Enabled tablets, running or not; info.connection counts them */
    private enabledIds = new Set<string>();
    /** Enabled tablets that cannot run: refused or failed start, or REST polling stopped by a 401 */
    private readonly problems = new Map<string, Problem>();
    private broker?: Broker;
    private deviceManager?: FreekioskDeviceManager;
    private brokerProblem?: Problem;
    private stopping = false;
    /** Set while startAll runs: one broker attempt per instance start, not one per MQTT tablet */
    private startingAll = false;
    /** Tail of the action queue; never rejects */
    private queue: Promise<unknown> = Promise.resolve();

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'freekiosk' });
        this.on('ready', () => {
            this.onReady()
                .catch(async err => {
                    this.log.error(
                        `Start failed: ${describeError(err)}; the adapter stays idle until the instance is restarted`,
                    );
                    await this.stopAll();
                    await this.markOffline();
                })
                .catch(err => this.log.error(`Cleanup after the failed start: ${describeError(err)}`));
        });
        this.on('unload', callback => {
            void this.onUnload(callback);
        });
        this.on('message', obj => {
            this.onMessage(obj).catch(err => this.log.warn(`Message ${obj.command}: ${describeError(err)}`));
        });
    }

    /**
     * Answers `getHealth` of admin (page "Health") with the problems the device manager cards show
     * and low storage of online tablets.
     * Other messages are left to the device manager.
     *
     * @param obj the message
     */
    private async onMessage(obj: ioBroker.Message): Promise<void> {
        if (obj?.command !== 'getHealth' || !obj.callback) {
            return;
        }
        const status = new Map([...this.tablets].map(([id, t]) => [id, { online: t.online, storage: t.storage }]));
        const findings = healthFindings(await this.listTablets(), status);
        this.sendTo(obj.from, obj.command, { findings }, obj.callback);
    }

    private async onReady(): Promise<void> {
        await this.setState('info.connection', false, true);
        const migration = migrationRows(this.config.devices);
        if (migration) {
            await this.migrate(migration);
            return;
        }
        const system = await this.getForeignObjectAsync('system.config');
        this.language = system?.common.language || 'en';
        // build/main.js -> admin/i18n, shared with the admin page
        await I18n.init(path.join(__dirname, '..', 'admin'), this);
        const { settings, errors } = validateSettings(this.config as unknown as Record<string, unknown>);
        for (const p of errors) {
            this.log.error(english(p));
        }
        this.settings = settings;
        // Before the tablets start, so the tab answers during a long start; actions wait in the queue.
        this.deviceManager = new FreekioskDeviceManager(this);
        this.on('stateChange', (id, state) => {
            this.onStateChange(id, state).catch(err => this.log.error(`Command ${id} failed: ${describeError(err)}`));
        });
        await this.enqueue(() => this.startAll(), undefined);
    }

    /**
     * Turns the 0.1.x device table into device objects. The table is set to null, not deleted:
     * js-controller fills missing native keys from io-package.json on every up- and downgrade, and
     * 0.1.x deletes every tablet missing from its table, but reads null as "no table".
     *
     * @param result device objects to write and rows to report
     */
    private async migrate(result: MigrationResult): Promise<void> {
        for (const { id, name, native } of result.create) {
            await this.extendObjectAsync(id, { type: 'device', common: { name }, native });
        }
        // A device object without a row and without stored settings was kept by 0.1.x (which wrote
        // native {}) because of custom settings, and did not run. It stays off, so it neither logs a
        // configuration error nor keeps info.connection false. One stored by this version keeps running.
        const created = new Set(result.create.map(c => c.id));
        for (const { id, native } of await this.loadEntries()) {
            if (!created.has(id) && !(isObject(native) && typeof native.enabled === 'boolean')) {
                await this.extendObjectAsync(id, { native: { enabled: false } });
                this.log.info(`Tablet "${id}" was not in the device table; it stays disabled in the device manager`);
            }
        }
        for (const row of result.rejected) {
            // JSON keeps control characters in the name out of the log line.
            this.log.warn(
                `Tablet not taken over from the device table (object ID unusable or used twice, or more than 50 tablets); add it again in the device manager: ${JSON.stringify(row)}`,
            );
        }
        // Writing only this key leaves the encrypted settings untouched.
        await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native: { devices: null } });
        this.log.info(
            result.create.length || result.rejected.length
                ? 'The tablets moved from the instance settings to the device manager; the instance restarts'
                : 'Device table was empty; nothing to migrate, the instance restarts once',
        );
    }

    /**
     * Runs one action after the other, so two quick clicks cannot interleave. A job still waiting when
     * the adapter stops does not run: it would write objects after the unload.
     *
     * @param job the action
     * @param stopped the answer of a job that did not run
     */
    private enqueue<T>(job: () => Promise<T>, stopped: T): Promise<T> {
        const run = this.queue.then(() => (this.stopping ? stopped : job()));
        this.queue = run.catch(() => undefined);
        return run;
    }

    /**
     * Queues a device manager action.
     *
     * @param job the action; resolves with why it was refused
     */
    private action(job: () => Promise<Problem | undefined>): Promise<Problem | undefined> {
        return this.enqueue(job, problem('problemStopping'));
    }

    /**
     * The stored tablet and every other one, or why there is none.
     *
     * @param id object ID segment
     */
    private async loadStored(id: string): Promise<{ stored: TabletEntry; others: TabletEntry[] } | Problem> {
        const entries = await this.loadEntries();
        const stored = entries.find(e => e.id === id);
        return stored ? { stored, others: entries.filter(e => e !== stored) } : problem('problemNotFound', id);
    }

    /**
     * After a failed write: starts the stored configuration again if it ran, or puts back the problem
     * of one the start refused.
     *
     * @param stored the tablet as stored before
     * @param wasRunning whether it ran
     * @param previousProblem its problem before
     */
    private async restore(stored: TabletEntry, wasRunning: boolean, previousProblem?: Problem): Promise<void> {
        if (wasRunning) {
            await this.startEntry(stored);
        } else if (previousProblem) {
            this.problems.set(stored.id, previousProblem);
            await this.updateConnection();
        }
    }

    /** Every device object directly below the namespace; a broken one becomes an entry without native. */
    private async loadEntries(): Promise<TabletEntry[]> {
        const prefix = `${this.namespace}.`;
        const view = await this.getObjectViewAsync('system', 'device', {
            startkey: prefix,
            endkey: `${prefix}香`,
        });
        const entries: TabletEntry[] = [];
        for (const row of view.rows) {
            const id = row.id.slice(prefix.length);
            if (!id || id.includes('.')) {
                continue;
            }
            try {
                entries.push({
                    id,
                    name: cleanName(row.value.common.name, id, this.language),
                    native: row.value.native,
                });
            } catch {
                entries.push({ id, name: id, native: undefined });
            }
        }
        return entries;
    }

    private async startAll(): Promise<void> {
        const entries = await this.loadEntries();
        const results = validateTablets(entries, this.settings.mqttProblem);
        this.enabledIds = new Set([...results].filter(([, r]) => r.enabled).map(([id]) => id));
        this.startingAll = true;
        try {
            for (const { id, name } of entries) {
                const r = results.get(id);
                if (!r?.enabled) {
                    continue;
                }
                if (r.problem) {
                    this.problems.set(id, r.problem);
                    this.log.error(`${name}: ${english(r.problem)}`);
                } else if (r.device) {
                    await this.startTablet(r.device);
                }
            }
        } finally {
            this.startingAll = false;
        }
        if (!this.enabledIds.size) {
            this.log.warn(
                'No tablet configured; add one in the device manager (instance settings, tab "Tablets", or the admin sidebar)',
            );
        }
        await this.updateConnection();
    }

    /**
     * Creates the tablet's objects, registers it and starts polling or adds its topic ID to the
     * broker. Catches its own errors: the tablet gets "start failed" as its problem.
     *
     * @param device the tablet's validated settings
     */
    private async startTablet(device: DeviceConfig): Promise<void> {
        // A running tablet restarts; an earlier problem is cleared.
        await this.stopTablet(device.id);
        if (this.stopping) {
            return;
        }
        try {
            await this.createObjects(device);
            if (this.stopping) {
                return;
            }
            const tablet: Tablet = {
                config: device,
                online: false,
                failLogged: false,
                stopped: false,
                abort: new AbortController(),
                submitStatus: latestOnly(
                    raw => this.applyStatus(tablet, raw),
                    err => this.log.warn(`${device.name}: status not stored: ${describeError(err)}`),
                ),
                submitImage: {},
                requestImage: {},
            };
            // Registered only with its objects in place, so markOffline() never writes a missing state.
            this.tablets.set(device.id, tablet);
            if (device.transport === 'rest') {
                this.startPolling(tablet, device, this.settings.restInterval);
            } else {
                this.byTopic.set(device.topicId, tablet);
                await this.ensureBroker();
                this.broker?.addTopic(device.topicId);
            }
            for (const def of commandStates(device.transport)) {
                await this.subscribeStatesAsync(`${device.id}.${def.id}`);
            }
        } catch (err) {
            const failed = problem('problemStartFailed', describeError(err));
            this.log.error(`${device.name}: ${english(failed)}`);
            await this.stopTablet(device.id);
            this.problems.set(device.id, failed);
        }
        await this.updateConnection();
    }

    /**
     * Stops polling, aborts in-flight requests, unsubscribes, removes the topic ID from the broker,
     * marks the tablet stopped and offline and unregisters it.
     *
     * @param id object ID segment
     */
    private async stopTablet(id: string): Promise<void> {
        this.problems.delete(id);
        const tablet = this.tablets.get(id);
        if (tablet) {
            tablet.stopped = true;
            tablet.abort.abort();
            tablet.poller?.stop();
            const { config } = tablet;
            if (config.transport === 'mqtt') {
                this.byTopic.delete(config.topicId);
                // Disconnects the tablet without an online event; info.unreachable is written below.
                this.broker?.removeTopic(config.topicId);
            }
            this.tablets.delete(id);
            try {
                for (const def of commandStates(config.transport)) {
                    await this.unsubscribeStatesAsync(`${id}.${def.id}`);
                }
                await this.writeOnline(id, false);
            } catch (err) {
                // The objects may be gone already.
                this.log.debug(`${config.name}: stop: ${describeError(err)}`);
            }
        }
        await this.updateConnection();
    }

    /** Top level of the instance's file storage; empty before the first image was stored. */
    private async imageFolders(): Promise<ioBroker.ReadDirResult[]> {
        try {
            return await this.readDirAsync(this.namespace, '');
        } catch (err) {
            // The file database reports a storage folder that was never written as "Not exists".
            if (err instanceof Error && err.message === 'Not exists') {
                return [];
            }
            throw err;
        }
    }

    private async createObjects(device: DeviceConfig): Promise<void> {
        // The device object itself stays as stored: its name and native belong to the device manager.
        const defs = statesFor(device.transport);
        // extendObject keeps common metadata current across versions; user renames are overwritten.
        for (const channel of new Set(defs.map(def => def.id.split('.')[0]))) {
            await this.extendObjectAsync(`${device.id}.${channel}`, {
                type: 'channel',
                common: { name: CHANNELS[channel] },
                native: {},
            });
        }
        for (const def of defs) {
            await this.extendObjectAsync(`${device.id}.${def.id}`, {
                type: 'state',
                common: commonOf(def),
                native: {},
            });
        }
        const obsolete = new Map(
            Object.entries(REPLACED_STATES).map(([id, by]) => [
                id,
                `is replaced by ${this.namespace}.${device.id}.${by}`,
            ]),
        );
        if (device.transport === 'rest') {
            for (const id of mqttOnlyIds()) {
                obsolete.set(id, 'exists only for MQTT tablets');
            }
        }
        for (const [id, reason] of obsolete) {
            const full = `${device.id}.${id}`;
            const obj = await this.getObjectAsync(full);
            if (hasCustom(obj)) {
                this.log.warn(
                    `${device.name}: ${this.namespace}.${full} ${reason} but is kept because it has custom settings such as history. Remove the custom settings to have it deleted at the next start.`,
                );
            } else if (obj) {
                await this.delObjectAsync(full);
            }
        }
        await this.setStateAsync(`${device.id}.info.transport`, device.transport, true);
        await this.writeOnline(device.id, false);
    }

    private target(device: RestDevice): RestTarget {
        return { host: device.host, port: device.port, apiKey: this.settings.restApiKey };
    }

    private startPolling(tablet: Tablet, device: RestDevice, intervalSec: number): void {
        tablet.poller = new Poller(() => this.pollOnce(tablet, device, intervalSec), intervalSec * 1000, {
            set: (fn, ms) => this.setTimeout(fn, ms),
            clear: handle => this.clearTimeout(handle as ioBroker.Timeout),
        });
        tablet.poller.start();
    }

    private async pollOnce(tablet: Tablet, device: RestDevice, intervalSec: number): Promise<void> {
        const { name, host } = device;
        let status: unknown;
        try {
            status = await fetchStatus(this.target(device), tablet.abort.signal);
        } catch (err) {
            if (this.inactive(tablet)) {
                return;
            }
            if (err instanceof HttpError && err.status === 401) {
                // Kept until stopTablet: the card and admin's page "Health" show it.
                const refused = problem(this.settings.restApiKey ? 'problemApiKeyRejected' : 'problemApiKeyMissing');
                this.problems.set(device.id, refused);
                this.log.error(`${name} (${host}): ${english(refused)}`);
                tablet.poller?.stop();
            } else if (!tablet.failLogged) {
                this.log.warn(
                    `${name} (${host}) not reachable: ${describeError(err)}; retrying every ${intervalSec} s`,
                );
                tablet.failLogged = true;
            } else {
                this.log.debug(`${name} (${host}) still not reachable: ${describeError(err)}`);
            }
            await this.setOnline(tablet, false);
            return;
        }
        if (this.inactive(tablet)) {
            return;
        }
        if (!tablet.online) {
            this.log.info(`${name} (${host}) is reachable`);
        }
        tablet.failLogged = false;
        // A failed state write says nothing about the tablet: it stays online and is not "not reachable".
        try {
            await this.setOnline(tablet, true);
            await this.applyStatus(tablet, status);
        } catch (err) {
            if (!this.inactive(tablet)) {
                this.log.warn(`${name}: status not stored: ${describeError(err)}`);
            }
        }
    }

    /**
     * Starts the broker unless it runs or the MQTT settings are invalid. Every start of an MQTT tablet
     * by an action calls it, so a port that was busy is tried again; the instance start tries once.
     * Known limit: an idle broker keeps the port until the next restart.
     */
    private async ensureBroker(): Promise<void> {
        if (this.broker || (this.startingAll && this.brokerProblem)) {
            return;
        }
        const settings = this.settings;
        if (settings.mqttProblem) {
            this.brokerProblem = settings.mqttProblem;
            return;
        }
        // Broker events for a running tablet, dropped once the adapter stops.
        const forTablet =
            <A extends unknown[]>(handle: (tablet: Tablet, ...args: A) => void) =>
            (topicId: string, ...args: A): void => {
                const tablet = this.byTopic.get(topicId);
                if (tablet && !this.stopping) {
                    handle(tablet, ...args);
                }
            };
        try {
            const broker = await Broker.start(
                {
                    port: settings.mqttPort,
                    baseTopic: settings.mqttBaseTopic,
                    user: settings.mqttUser,
                    password: settings.mqttPassword,
                    // MQTT tablets registered while an earlier attempt failed are known at once.
                    topicIds: [...this.byTopic.keys()],
                },
                {
                    status: forTablet((tablet, raw: unknown) => tablet.submitStatus(raw)),
                    online: forTablet((tablet, online: boolean) => {
                        this.log.info(`${tablet.config.name} ${online ? 'connected' : 'disconnected'} (MQTT)`);
                        this.setOnline(tablet, online).catch(err =>
                            this.log.warn(`${tablet.config.name}: ${describeError(err)}`),
                        );
                    }),
                    image: forTablet((tablet, kind: ImageKind, data: Buffer) => {
                        const submit = (tablet.submitImage[kind] ??= latestOnly(
                            (image: Buffer) => this.storeImage(tablet, kind, image, 'jpg'),
                            err => this.log.warn(`${tablet.config.name}: image not stored: ${describeError(err)}`),
                        ));
                        submit(data);
                    }),
                    unknownTablet: topicId =>
                        this.log.info(
                            `Tablet "${topicId}" connected but is unknown; add a tablet with topic ID ${topicId} in the device manager`,
                        ),
                    dropped: (topicId, reason) => this.log.warn(`${topicId}: message dropped, ${reason}`),
                    loginRefused: address =>
                        this.log.warn(`MQTT login refused from ${address}; check user and password in FreeKiosk`),
                    error: err => this.log.error(`MQTT broker: ${describeError(err)}`),
                },
            );
            if (this.stopping) {
                await broker.close();
                return;
            }
            this.broker = broker;
            this.brokerProblem = undefined;
            this.log.info(`MQTT broker listening on port ${settings.mqttPort}`);
            void registerUsedResource(this, 'tcpPort', { port: settings.mqttPort });
        } catch (err) {
            this.log.error(
                `MQTT broker could not start on port ${settings.mqttPort}: ${describeError(err)}. MQTT tablets stay offline; check the port on the MQTT tab. Trying again with the next MQTT tablet that starts.`,
            );
            this.brokerProblem = problem('problemBroker', describeError(err));
        }
    }

    /**
     * True once the adapter or the tablet stopped; its late results are dropped.
     *
     * @param tablet the tablet
     */
    private inactive(tablet: Tablet): boolean {
        return this.stopping || tablet.stopped;
    }

    private async applyStatus(tablet: Tablet, raw: unknown): Promise<void> {
        if (this.inactive(tablet)) {
            return;
        }
        const { values, skipped } = mapStatus(raw, tablet.config.transport);
        tablet.storage = readStorage(raw) ?? tablet.storage;
        if (skipped.length) {
            this.log.debug(`${tablet.config.name}: skipped status fields ${skipped.join(', ')}`);
        }
        for (const [id, value] of values) {
            if (this.inactive(tablet)) {
                return;
            }
            await this.setStateChangedAsync(`${tablet.config.id}.${id}`, value, true);
        }
        if (this.inactive(tablet)) {
            return;
        }
        await this.setStateAsync(`${tablet.config.id}.info.lastUpdate`, Date.now(), true);
    }

    private async setOnline(tablet: Tablet, online: boolean): Promise<void> {
        if (this.inactive(tablet) || tablet.online === online) {
            return;
        }
        tablet.online = online;
        await this.writeOnline(tablet.config.id, online);
        await this.updateConnection();
    }

    /**
     * Writes info.unreachable, the inverse of the online flag.
     *
     * @param id object ID of the tablet
     * @param online whether the tablet is reachable
     */
    private async writeOnline(id: string, online: boolean): Promise<void> {
        await this.setStateAsync(`${id}.info.unreachable`, !online, true);
    }

    /**
     * info.connection: true while at least one tablet is enabled, none of them has a problem and
     * every one of them runs and is online.
     */
    private async updateConnection(): Promise<void> {
        if (this.stopping) {
            return;
        }
        const value =
            this.enabledIds.size > 0 &&
            [...this.enabledIds].every(id => !this.problems.has(id) && this.tablets.get(id)?.online === true);
        // A plain write: get-compare-set could lose a value when two calls interleave.
        await this.setStateAsync('info.connection', value, true);
    }

    private async storeImage(tablet: Tablet, kind: ImageKind, data: Buffer, ext: 'png' | 'jpg'): Promise<void> {
        if (this.inactive(tablet)) {
            return;
        }
        const file = `${tablet.config.id}/${kind}.${ext}`;
        await this.writeFileAsync(this.namespace, file, data);
        if (this.inactive(tablet)) {
            return;
        }
        await this.setStateAsync(`${tablet.config.id}.images.${kind}`, `/${this.namespace}/${file}`, true);
        await this.setStateAsync(`${tablet.config.id}.images.${kind}Time`, Date.now(), true);
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (!state || state.ack || this.stopping) {
            return;
        }
        const relative = id.slice(this.namespace.length + 1);
        const dot = relative.indexOf('.');
        const tablet = this.tablets.get(relative.slice(0, dot));
        if (!tablet) {
            return;
        }
        const result = await this.sendCommand(tablet, relative.slice(dot + 1), state.val);
        if ('key' in result && !this.inactive(tablet)) {
            this.log.warn(`${tablet.config.name}: ${english(result)}`);
        }
    }

    /**
     * Sends a command to a tablet: validation, offline check, transport, acknowledgement.
     *
     * @param tablet running tablet
     * @param stateId command ID below the tablet, e.g. `screen.on`
     * @param value the value to send
     * @returns the acknowledged state, or why nothing was sent or the tablet refused
     */
    private async sendCommand(
        tablet: Tablet,
        stateId: string,
        value: ioBroker.StateValue,
    ): Promise<ioBroker.State | Problem> {
        // A slider command of the device manager can fire while the adapter stops.
        if (this.inactive(tablet)) {
            return problem('problemNotRunning');
        }
        const device = tablet.config;
        const id = `${device.id}.${stateId}`;
        const built = buildCommand(stateId, value);
        if ('error' in built) {
            return problem('problemCommandInvalid', stateId, built.error);
        }
        if (!tablet.online) {
            return problem('problemOffline', stateId);
        }
        const command = built.command;
        try {
            if (device.transport === 'rest') {
                if (command.rest) {
                    await sendRest(this.target(device), command.rest, tablet.abort.signal);
                } else if (command.image) {
                    // Asynchronous: the button is acknowledged once the image is stored.
                    this.requestImage(tablet, device, command.image, id, stateId);
                    return await this.stateOf(id);
                } else {
                    return problem('problemNotAvailable', stateId, 'REST');
                }
                tablet.poller?.trigger();
            } else {
                if (!command.mqtt || !this.broker) {
                    return problem('problemNotAvailable', stateId, 'MQTT');
                }
                if (command.image) {
                    // FreeKiosk ignores a capture of a stream that is off; unknown counts as on.
                    const stream = command.image === 'screenshot' ? 'screenshot' : 'camera';
                    const enabled = await this.getStateAsync(`${device.id}.images.${stream}Enabled`);
                    if (enabled?.val === false) {
                        return problem('problemStreamOff', stateId, stream);
                    }
                }
                await this.broker.publish(device.topicId, command.mqtt.entity, command.mqtt.payload);
            }
            // Stopped or deleted during the request: no acknowledgement for a tablet that no longer runs.
            if (this.inactive(tablet)) {
                return problem('problemNotRunning');
            }
            await this.setStateAsync(id, command.ackValue, true);
            this.log.debug(`${device.name}: ${stateId} sent`);
            return await this.stateOf(id);
        } catch (err) {
            // Stopping the tablet aborts its request; the reason is the stop, not the abort.
            return this.inactive(tablet) ? problem('problemNotRunning') : commandProblem(stateId, err);
        }
    }

    private async stateOf(id: string): Promise<ioBroker.State> {
        const state = await this.getStateAsync(id);
        if (!state) {
            throw new Error(`${id} has no state`);
        }
        return state;
    }

    /**
     * REST image download: one per tablet and kind at a time, presses during a download collapse
     * into one more download, so an older image can never overwrite a newer one.
     *
     * @param tablet REST tablet
     * @param device the tablet's settings
     * @param kind image to download
     * @param id ID of the button below the namespace, acknowledged after the image is stored
     * @param stateId button ID below the tablet, for log lines
     */
    private requestImage(tablet: Tablet, device: RestDevice, kind: ImageKind, id: string, stateId: string): void {
        const { name } = device;
        const request = (tablet.requestImage[kind] ??= latestOnly<void>(
            async () => {
                const image = await fetchImage(this.target(device), kind, tablet.abort.signal);
                if (this.inactive(tablet)) {
                    return;
                }
                await this.storeImage(tablet, kind, image.data, image.ext);
                if (this.inactive(tablet)) {
                    return;
                }
                await this.setStateAsync(id, true, true);
                tablet.poller?.trigger();
                this.log.debug(`${name}: ${stateId} sent`);
            },
            err => this.commandFailed(tablet, stateId, err),
        ));
        request();
    }

    private commandFailed(tablet: Tablet, stateId: string, err: unknown): void {
        if (this.inactive(tablet)) {
            return;
        }
        this.log.warn(`${tablet.config.name}: ${english(commandProblem(stateId, err))}`);
    }

    /**
     * Starts a tablet if its stored settings are valid.
     *
     * @param entry the tablet as stored
     */
    private async startEntry(entry: TabletEntry): Promise<void> {
        const r = validateDevice(entry.id, entry.name, entry.native);
        if ('device' in r) {
            await this.startTablet(r.device);
        }
    }

    /** Every tablet with its stored settings and runtime state. Not queued. */
    public async listTablets(): Promise<TabletView[]> {
        const entries = await this.loadEntries();
        return entries.map(({ id, name, native }) => {
            const tablet = this.tablets.get(id);
            const r = validateDevice(id, name, native);
            const view: TabletView = {
                id,
                name,
                native: isObject(native) ? native : {},
                enabled: isEnabled(native),
            };
            if ('device' in r) {
                view.device = r.device;
            }
            const found =
                'problem' in r
                    ? r.problem
                    : (this.problems.get(id) ?? (tablet?.config.transport === 'mqtt' ? this.brokerProblem : undefined));
            if (found) {
                view.problem = found;
            }
            return view;
        });
    }

    /**
     * Adds and starts a tablet.
     *
     * @param id object ID segment
     * @param name display name as entered
     * @param form form data: transport, host, port, topic ID
     * @returns why it was refused
     */
    public addTablet(id: string, name: string, form: Record<string, unknown>): Promise<Problem | undefined> {
        return this.action(async () => {
            const entries = await this.loadEntries();
            const candidate = { id, name: cleanName(name, id, this.language), native: formNative(id, form, true) };
            const refused = checkAction(candidate, entries, this.settings.mqttProblem);
            if (refused) {
                return refused;
            }
            if (await this.getObjectAsync(id)) {
                return problem('problemIdExists', id);
            }
            await this.extendObjectAsync(id, {
                type: 'device',
                common: { name: candidate.name },
                native: candidate.native,
            });
            this.enabledIds.add(id);
            await this.startEntry(candidate);
            return undefined;
        });
    }

    /**
     * Changes a tablet: validate, stop, write, start. The object ID and `enabled` stay.
     *
     * @param id object ID segment
     * @param name display name as entered
     * @param form form data: transport, host, port, topic ID
     * @returns why it was refused or failed
     */
    public editTablet(id: string, name: string, form: Record<string, unknown>): Promise<Problem | undefined> {
        return this.action(async () => {
            const found = await this.loadStored(id);
            if ('key' in found) {
                return found;
            }
            const { stored, others } = found;
            const enabled = isEnabled(stored.native);
            const candidate = {
                id,
                name: cleanName(name, id, this.language),
                native: formNative(id, form, enabled, isObject(stored.native) ? stored.native.port : undefined),
            };
            const refused = checkAction(candidate, others, this.settings.mqttProblem);
            if (refused) {
                return refused;
            }
            // Only a configuration that ran goes back on a failed write; one the start refused keeps its problem.
            const wasRunning = this.tablets.has(id);
            const previousProblem = this.problems.get(id);
            await this.stopTablet(id);
            try {
                await this.extendObjectAsync(id, { common: { name: candidate.name }, native: candidate.native });
            } catch (err) {
                await this.restore(stored, wasRunning, previousProblem);
                return problem('problemStartFailed', describeError(err));
            }
            if (enabled) {
                await this.startEntry(candidate);
            }
            return undefined;
        });
    }

    /**
     * Switches a tablet on or off.
     *
     * @param id object ID segment
     * @param enabled whether it runs
     * @returns why enabling was refused
     */
    public setTabletEnabled(id: string, enabled: boolean): Promise<Problem | undefined> {
        return this.action(async () => {
            const found = await this.loadStored(id);
            if ('key' in found) {
                return found;
            }
            const { stored, others } = found;
            if (!enabled) {
                await this.extendObjectAsync(id, { native: { enabled: false } });
                this.enabledIds.delete(id);
                await this.stopTablet(id);
                return undefined;
            }
            const candidate = {
                ...stored,
                native: { ...(isObject(stored.native) ? stored.native : {}), enabled: true },
            };
            const refused = checkAction(candidate, others, this.settings.mqttProblem);
            if (refused) {
                return refused;
            }
            await this.extendObjectAsync(id, { native: { enabled: true } });
            this.enabledIds.add(id);
            await this.startEntry(candidate);
            return undefined;
        });
    }

    /**
     * Deletes a tablet with its objects and images, unless one of its states has custom settings.
     *
     * @param id object ID segment
     * @returns why nothing was deleted
     */
    public deleteTablet(id: string): Promise<Problem | undefined> {
        return this.action(async () => {
            // Only a tablet: "info", "" or "hall.battery" would delete other objects of the instance.
            const found = await this.loadStored(id);
            if ('key' in found) {
                return found;
            }
            const prefix = `${this.namespace}.${id}.`;
            const states = await this.getObjectViewAsync('system', 'state', {
                startkey: prefix,
                endkey: `${prefix}香`,
            });
            const custom = states.rows.filter(row => hasCustom(row.value)).map(row => row.id);
            if (custom.length > CUSTOM_LISTED) {
                const listed = custom.slice(0, CUSTOM_LISTED).join(', ');
                return problem('problemKeptCustomMore', listed, custom.length - CUSTOM_LISTED);
            }
            if (custom.length) {
                return problem('problemKeptCustom', custom.join(', '));
            }
            const wasRunning = this.tablets.has(id);
            const previousProblem = this.problems.get(id);
            await this.stopTablet(id);
            let failed: string | undefined;
            try {
                await this.delObjectAsync(id, { recursive: true });
                // js-controller skips an object marked common.dontDelete without an error.
                if (await this.getObjectAsync(id)) {
                    failed = 'the device object is protected by common.dontDelete';
                }
            } catch (err) {
                failed = describeError(err);
            }
            if (failed !== undefined) {
                // The tablet is still there: it runs on as stored, its objects are created again.
                await this.restore(found.stored, wasRunning, previousProblem);
                return problem('problemDeleteFailed', failed);
            }
            this.enabledIds.delete(id);
            await this.updateConnection();
            // A device object with another ID (created by a script) has no image folder of ours.
            if (ID_RE.test(id) && (await this.imageFolders()).some(entry => entry.isDir && entry.file === id)) {
                await this.delFileAsync(this.namespace, id);
            }
            return undefined;
        });
    }

    /**
     * Sends a command through the same path as a state write. Not queued: commands must not wait
     * for actions.
     *
     * @param id object ID segment
     * @param stateId command ID below the tablet, e.g. `screen.on`
     * @param value the value to send
     * @returns the acknowledged state, or why nothing was sent
     */
    public async sendTabletCommand(
        id: string,
        stateId: string,
        value: ioBroker.StateValue,
    ): Promise<ioBroker.State | Problem> {
        const tablet = this.tablets.get(id);
        if (!tablet) {
            return problem('problemNotRunning');
        }
        return this.sendCommand(tablet, stateId, value);
    }

    /** Stops all work and closes the broker; safe to call twice. */
    private async stopAll(): Promise<void> {
        this.stopping = true;
        for (const tablet of this.tablets.values()) {
            tablet.abort.abort();
            tablet.poller?.stop();
        }
        const broker = this.broker;
        this.broker = undefined;
        await broker?.close();
    }

    /** Writes every tablet and the instance connection offline. */
    private async markOffline(): Promise<void> {
        for (const tablet of this.tablets.values()) {
            await this.writeOnline(tablet.config.id, false);
        }
        await this.setStateAsync('info.connection', false, true);
    }

    private async onUnload(callback: () => void): Promise<void> {
        try {
            await this.stopAll();
            await this.markOffline();
        } catch (err) {
            this.log.error(`Unload: ${describeError(err)}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Freekiosk(options);
} else {
    (() => new Freekiosk())();
}
