import * as I18n from '@iobroker/adapter-core/i18n';
import type { AdapterInstance } from '@iobroker/adapter-core';
import {
    ACTIONS,
    DeviceManagement,
    type ActionContext,
    type ControlState,
    type DeviceAction,
    type DeviceControl,
    type DeviceDetails,
    type DeviceInfo,
    type DeviceLoadContext,
    type DeviceRefreshResponse,
    type ErrorResponse,
    type InstanceDetails,
    type InstanceRefreshResponse,
    type JsonFormData,
    type JsonFormSchema,
} from '@iobroker/dm-utils';
import { isIP } from 'node:net';
import { problem, translated, type DeviceConfig, type Problem } from './config';

/** One tablet as the device manager shows it. */
export interface TabletView {
    /** Object ID segment */
    id: string;
    /** Display name */
    name: string;
    /** Stored native, {} when missing or broken */
    native: Record<string, unknown>;
    /** Whether the tablet is switched on */
    enabled: boolean;
    /** Valid configuration of the active transport */
    device?: DeviceConfig;
    /** Configuration error, refused start, failed start, or broker problem (running MQTT) */
    problem?: Problem;
}

/** What the device manager needs from the adapter; every action is validated and queued there. */
export interface TabletHost {
    /** Adapter namespace, e.g. freekiosk.0 */
    readonly namespace: string;
    /** System language */
    readonly language: string;
    /** Reads a state below the namespace */
    getStateAsync(id: string): Promise<ioBroker.State | null | undefined>;
    /** Every tablet with its stored settings and runtime state */
    listTablets(): Promise<TabletView[]>;
    /** Adds and starts a tablet; returns why it was refused */
    addTablet(id: string, name: string, native: Record<string, unknown>): Promise<Problem | undefined>;
    /** Changes a tablet; returns why it was refused or failed */
    editTablet(id: string, name: string, native: Record<string, unknown>): Promise<Problem | undefined>;
    /** Switches a tablet on or off; returns why enabling was refused */
    setTabletEnabled(id: string, enabled: boolean): Promise<Problem | undefined>;
    /** Deletes a tablet; returns why nothing was deleted */
    deleteTablet(id: string): Promise<Problem | undefined>;
    /** Sends a command; returns the acknowledged state or why nothing was sent */
    sendTabletCommand(id: string, stateId: string, value: ioBroker.StateValue): Promise<ioBroker.State | Problem>;
}

/**
 * Translated text of an admin/i18n key. Always call it with a string literal: the i18n test finds the
 * keys by scanning the calls of this function for literals.
 *
 * @param key message key
 */
export function ui(key: string): ioBroker.Translated {
    return I18n.getTranslatedObject(key);
}

function message(err: unknown): string {
    // dm-gui shows only a non-empty message; an empty one would leave the dialog open for good.
    return (err instanceof Error ? err.message : String(err)) || 'unknown error';
}

function str(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function hostPort(host: string, port: number): string {
    return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

// The checks of validateDevice as admin expressions over `data`. Field validators and Apply rules are
// built from the same snippets, so they cannot drift apart.
const TRANSPORT_OK = `['rest', 'mqtt'].includes(data.transport)`;
const ID_OK = `/^[A-Za-z0-9_-]{1,32}$/.test((data.id || '').trim()) && (data.id || '').trim() !== 'info'`;
const HOST_OK = `(data.transport !== 'rest' || (h => /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(h) || (/^[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*$/.test(h) && (() => { try { return !!new URL('http://[' + h + ']').host; } catch (e) { return false; } })()))((data.host || '').trim()))`;
const PORT_OK = `(data.transport !== 'rest' || (Number.isInteger(data.port) && data.port >= 1 && data.port <= 65535))`;
// Normalized like normalizeTopicId: lowercasing can make a text longer (İ becomes i + U+0307).
const topicOk = (fallback: string): string =>
    `(data.transport !== 'mqtt' || ((data.topicId || '').trim() || ${fallback}).toLowerCase().replace(/[^a-z0-9_-]/g, '_').length <= 64)`;
const ADD_TOPIC_OK = topicOk(`(data.id || '').trim()`);
// The edit form has no ID field; the stored ID comes along as data._id.
const EDIT_TOPIC_OK = topicOk(`data._id || ''`);

/** applyDisabledRule of the add form: true disables Apply */
export const ADD_RULE = `!(${TRANSPORT_OK} && (${ID_OK}) && ${HOST_OK} && ${PORT_OK} && ${ADD_TOPIC_OK})`;
/** applyDisabledRule of the edit form */
export const EDIT_RULE = `!(${TRANSPORT_OK} && ${HOST_OK} && ${PORT_OK} && ${EDIT_TOPIC_OK})`;

const FULL = { xs: 12, sm: 12, md: 12, lg: 12, xl: 12 } as const;

/**
 * The add or edit form.
 *
 * @param withId add form: with the object ID field
 * @param error why the last attempt was refused, shown at the top
 */
export function formSchema(withId: boolean, error?: ioBroker.Translated): JsonFormSchema {
    const items: JsonFormSchema['items'] = {};
    if (error) {
        items._error = { type: 'staticText', text: error, ...FULL };
    }
    items.name = { type: 'text', label: ui('Name'), maxLength: 64, ...FULL };
    if (withId) {
        items.id = {
            type: 'text',
            label: ui('Object ID'),
            maxLength: 32,
            validator: ID_OK,
            help: ui('idHelp'),
            ...FULL,
        };
    }
    items.transport = {
        type: 'select',
        label: ui('Transport'),
        options: [
            { label: 'REST', value: 'rest' },
            { label: 'MQTT', value: 'mqtt' },
        ],
        ...FULL,
    };
    items.host = {
        type: 'text',
        label: ui('Host'),
        hidden: "data.transport !== 'rest'",
        // json-config prepends no `return` to a validator that contains one.
        validator: `return ${HOST_OK}`,
        help: ui('hostHelp'),
        ...FULL,
        md: 8,
        lg: 8,
        xl: 8,
    };
    items.port = {
        type: 'number',
        label: ui('Port'),
        min: 1,
        max: 65535,
        hidden: "data.transport !== 'rest'",
        validator: PORT_OK,
        help: ui('portHelp'),
        ...FULL,
        md: 4,
        lg: 4,
        xl: 4,
    };
    items.topicId = {
        type: 'text',
        label: ui('Topic ID'),
        hidden: "data.transport !== 'mqtt'",
        maxLength: 64,
        validator: withId ? ADD_TOPIC_OK : EDIT_TOPIC_OK,
        help: ui('topicIdHelp'),
        ...FULL,
    };
    return { type: 'panel', items };
}

/** A slider sends at most one command per this time, with the last value */
export const SLIDE_MS = 250;

const NONE: DeviceRefreshResponse<string> = { refresh: 'none' };
const DEVICES: DeviceRefreshResponse<string> = { refresh: 'devices' };

/**
 * Device Manager tab: add/edit forms, tablet cards and controls. All work happens in the adapter. No
 * communication state: cards follow states through stateId bindings.
 */
export class FreekioskDeviceManager extends DeviceManagement<AdapterInstance & TabletHost> {
    /** Slider moves waiting to be sent, by tablet and state */
    private readonly sliding = new Map<
        string,
        { value: ioBroker.StateValue; done: Promise<ioBroker.State | ErrorResponse> }
    >();

    protected getInstanceInfo(): InstanceDetails {
        return {
            apiVersion: 'v3',
            actions: [
                {
                    id: 'add',
                    icon: 'add',
                    title: ui('Add tablet'),
                    description: ui('Add tablet'),
                    handler: context => this.add(context),
                },
            ],
        };
    }

    protected async loadDevices(context: DeviceLoadContext<string>): Promise<void> {
        let views: TabletView[] = [];
        try {
            views = await this.adapter.listTablets();
        } catch (err) {
            this.log.warn(`Device manager: loading the tablets failed: ${message(err)}`);
        }
        context.setTotalDevices(views.length);
        for (const v of views) {
            const actions = this.actionsOf(v);
            try {
                context.addDevice(await this.card(v, actions));
            } catch (err) {
                this.log.warn(`Device manager: card of ${v.id} failed: ${message(err)}`);
                context.addDevice({
                    id: v.id,
                    name: v.name,
                    enabled: v.enabled,
                    status: { warning: translated(problem('problemFailed', message(err))) },
                    actions,
                });
            }
        }
    }

    private async card(v: TabletView, actions: DeviceAction<string>[]): Promise<DeviceInfo<string>> {
        const base = `${this.adapter.namespace}.${v.id}`;
        // Only commands; read-only facts go to the details dialog, where they get a table layout. Not
        // bound to whether the tablet runs yet: dm-gui does not reload the cards when it starts, so a
        // card loaded during the instance start would keep its controls hidden. A command to a tablet
        // that does not run answers why. Every control needs the tablet: dm-gui 10.2.0 and later disable
        // them while info.unreachable is true and hide the control button when none is left; the actions
        // stay usable offline.
        const controls: DeviceControl<string>[] = [];
        if (v.enabled && v.device) {
            controls.push(
                {
                    id: 'screen',
                    type: 'switch',
                    label: ui('Screen on'),
                    description: ui('screenHelp'),
                    stateId: `${base}.screen.on`,
                    state: (await this.adapter.getStateAsync(`${v.id}.screen.on`)) ?? undefined,
                    handler: (_id, _control, state: ControlState) => this.command(v.id, 'screen.on', state),
                    getStateHandler: () => this.current(v.id, 'screen.on'),
                },
                // Shows screensaverActive, which FreeKiosk reports; screen.screensaver only holds the last
                // command sent from ioBroker.
                {
                    id: 'screensaver',
                    type: 'switch',
                    label: ui('Screensaver on'),
                    description: ui('screensaverHelp'),
                    stateId: `${base}.screen.screensaverActive`,
                    state: (await this.adapter.getStateAsync(`${v.id}.screen.screensaverActive`)) ?? undefined,
                    handler: (_id, _control, state: ControlState) => this.screensaver(v.id, state === true),
                    getStateHandler: () => this.current(v.id, 'screen.screensaverActive'),
                },
                await this.slider(v.id, 'brightness', 'screen.brightness', ui('Brightness')),
                {
                    id: 'autoBrightness',
                    type: 'switch',
                    label: ui('Auto brightness'),
                    description: ui('autoBrightnessHelp'),
                    stateId: `${base}.screen.autoBrightness`,
                    state: (await this.adapter.getStateAsync(`${v.id}.screen.autoBrightness`)) ?? undefined,
                    handler: (_id, _control, state: ControlState) => this.command(v.id, 'screen.autoBrightness', state),
                    getStateHandler: () => this.current(v.id, 'screen.autoBrightness'),
                },
                await this.slider(v.id, 'volume', 'audio.volume', ui('Volume')),
                { id: 'separator', type: 'divider', style: { margin: '8px 0' } },
                {
                    id: 'reload',
                    type: 'button',
                    label: ui('Reload page'),
                    description: ui('reloadHelp'),
                    icon: 'refresh',
                    variant: 'outlined',
                    handler: () => this.command(v.id, 'commands.reload', true),
                },
            );
        }
        const device = v.device;
        return {
            id: v.id,
            name: v.name,
            identifier: device
                ? device.transport === 'rest'
                    ? hostPort(device.host, device.port)
                    : device.topicId
                : undefined,
            manufacturer: { stateId: `${base}.info.manufacturer` },
            model: { stateId: `${base}.info.model` },
            status: v.problem
                ? { warning: translated(v.problem) }
                : {
                      connection: {
                          stateId: `${base}.info.unreachable`,
                          mapping: { true: 'disconnected', false: 'connected' },
                      },
                  },
            enabled: v.enabled,
            hasDetails: true,
            actions,
            controls: controls.map(c => ({ ...c, needsConnection: true })),
        };
    }

    /**
     * The details dialog: name and read-only facts of a tablet as they are now. Always a schema: dm-gui
     * renders the answer as a form and shows nothing usable for an error.
     *
     * @param id tablet ID, from the GUI
     */
    protected async getDeviceDetails(id: string): Promise<DeviceDetails<string>> {
        const items: JsonFormSchema['items'] = {};
        try {
            const view = (await this.adapter.listTablets()).find(v => v.id === id);
            if (!view) {
                items._error = { type: 'staticText', text: translated(problem('problemNotFound', id)), ...FULL };
                return { id, schema: { type: 'panel', items } };
            }
            items._name = { type: 'header', text: view.name, size: 4, ...FULL };
            const facts: [string, ioBroker.Translated, string?][] = [
                ['info.version', ui('FreeKiosk version')],
                ['info.android', ui('Android version')],
                ['info.ip', ui('IP address')],
                ['battery.level', ui('Battery'), '%'],
            ];
            for (const [stateId, label, unit] of facts) {
                const val = (await this.adapter.getStateAsync(`${id}.${stateId}`))?.val;
                const known = val !== null && val !== undefined && val !== '';
                items[stateId.replace('.', '_')] = {
                    type: 'staticInfo',
                    label,
                    data: known ? String(val) : '—',
                    ...(known && unit ? { unit } : {}),
                    ...FULL,
                };
            }
        } catch (err) {
            this.log.warn(`Device manager: details of ${id} failed: ${message(err)}`);
            items._error = { type: 'staticText', text: translated(problem('problemFailed', message(err))), ...FULL };
        }
        return { id, schema: { type: 'panel', items } };
    }

    private async slider(
        id: string,
        controlId: string,
        stateId: string,
        label: ioBroker.Translated,
    ): Promise<DeviceControl<string>> {
        return {
            id: controlId,
            type: 'slider',
            label,
            min: 0,
            max: 100,
            step: 1,
            unit: '%',
            stateId: `${this.adapter.namespace}.${id}.${stateId}`,
            state: (await this.adapter.getStateAsync(`${id}.${stateId}`)) ?? undefined,
            handler: (_id, _control, state: ControlState) => this.slide(id, stateId, state),
            getStateHandler: () => this.current(id, stateId),
        };
    }

    /**
     * Sends a slider value after SLIDE_MS; moves in the meantime only replace the value. dm-gui sends
     * every step of a drag, which would queue dozens of commands on the tablet.
     *
     * @param id tablet ID
     * @param stateId level state below the tablet
     * @param value slider value, validated by the adapter
     */
    private slide(id: string, stateId: string, value: ioBroker.StateValue): Promise<ioBroker.State | ErrorResponse> {
        const key = `${id}.${stateId}`;
        const waiting = this.sliding.get(key);
        if (waiting) {
            waiting.value = value;
            return waiting.done;
        }
        const entry = {
            value,
            // The adapter's timer is cleared on unload; the answer then never comes, as dm-gui is gone.
            done: new Promise<ioBroker.State | ErrorResponse>(resolve =>
                this.adapter.setTimeout(() => {
                    this.sliding.delete(key);
                    resolve(this.command(id, stateId, entry.value));
                }, SLIDE_MS),
            ),
        };
        this.sliding.set(key, entry);
        return entry.done;
    }

    private actionsOf(v: TabletView): DeviceAction<string>[] {
        return [
            {
                id: ACTIONS.ENABLE_DISABLE,
                handler: (_id, context) =>
                    this.act('enable/disable', context, () => this.adapter.setTabletEnabled(v.id, !v.enabled)),
            },
            { id: 'edit', icon: 'edit', description: ui('Edit'), handler: (_id, context) => this.edit(v, context) },
            {
                id: 'delete',
                icon: 'delete',
                description: ui('Delete'),
                confirmation: true,
                handler: (_id, context) => this.act('delete', context, () => this.adapter.deleteTablet(v.id)),
            },
        ];
    }

    /**
     * Runs an action and answers in any case: dm-utils never replies to a handler that throws.
     *
     * @param action name for the log
     * @param context the dialog
     * @param failed answer after an error
     * @param run the action
     */
    private async guard<T>(action: string, context: ActionContext, failed: T, run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (err) {
            this.log.warn(`Device manager: ${action} failed: ${message(err)}`);
            try {
                await context.showMessage(translated(problem('problemFailed', message(err))));
            } catch {
                // The dialog is gone; the log has the reason.
            }
            return failed;
        }
    }

    private add(context: ActionContext): Promise<InstanceRefreshResponse> {
        return this.guard('add', context, { refresh: false }, async () => {
            let data: JsonFormData = { name: '', id: '', transport: 'rest', host: '', port: 8080, topicId: '' };
            let error: ioBroker.Translated | undefined;
            for (;;) {
                const result = await context.showForm(formSchema(true, error), {
                    data,
                    title: ui('Add tablet'),
                    applyDisabledRule: ADD_RULE,
                    maxWidth: 'sm',
                });
                if (!result) {
                    return { refresh: false };
                }
                data = { ...data, ...result };
                const p = await this.adapter.addTablet(str(data.id), str(data.name), data);
                if (!p) {
                    return { refresh: true };
                }
                error = translated(p);
            }
        });
    }

    private edit(v: TabletView, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        return this.guard('edit', context, NONE, async () => {
            const n = v.native;
            let data: JsonFormData = {
                transport: 'rest',
                ...n,
                // A hand-edited value of another type would make the form rules throw.
                host: typeof n.host === 'string' ? n.host : '',
                port: typeof n.port === 'number' ? n.port : 8080,
                topicId: typeof n.topicId === 'string' ? n.topicId : '',
                name: v.name,
                _id: v.id,
            };
            let error: ioBroker.Translated | undefined;
            for (;;) {
                const result = await context.showForm(formSchema(false, error), {
                    data,
                    title: ui('Edit tablet'),
                    applyDisabledRule: EDIT_RULE,
                    maxWidth: 'sm',
                });
                if (!result) {
                    return NONE;
                }
                data = { ...data, ...result };
                const p = await this.adapter.editTablet(v.id, str(data.name), data);
                if (!p) {
                    return DEVICES;
                }
                error = translated(p);
            }
        });
    }

    /**
     * A card action without a form: shows why it was refused, or reloads the cards.
     *
     * @param action name for the log
     * @param context the dialog
     * @param run the adapter call; resolves with why it was refused
     */
    private act(
        action: string,
        context: ActionContext,
        run: () => Promise<Problem | undefined>,
    ): Promise<DeviceRefreshResponse<string>> {
        return this.guard(action, context, NONE, async () => {
            const p = await run();
            if (p) {
                await context.showMessage(translated(p));
                return NONE;
            }
            return DEVICES;
        });
    }

    /**
     * On shows the screensaver now. Off wakes the tablet: screensaver off would also turn FreeKiosk's
     * automatic screensaver off, which FreeKiosk does not report and nobody expects from this switch.
     *
     * @param id tablet ID
     * @param on switch position
     */
    private async screensaver(id: string, on: boolean): Promise<ioBroker.State | ErrorResponse> {
        if (on) {
            return this.command(id, 'screen.screensaver', true);
        }
        const r = await this.command(id, 'commands.wake', true);
        // The acknowledged wake button is true; the switch has to show off.
        return 'error' in r ? r : { ...r, val: false };
    }

    private async command(
        id: string,
        stateId: string,
        value: ioBroker.StateValue,
    ): Promise<ioBroker.State | ErrorResponse> {
        try {
            const r = await this.adapter.sendTabletCommand(id, stateId, value);
            if (!('key' in r)) {
                return r;
            }
            return this.failure(r);
        } catch (err) {
            this.log.warn(`Device manager: ${stateId} failed: ${message(err)}`);
            return this.failure(problem('problemFailed', message(err)));
        }
    }

    private async current(id: string, stateId: string): Promise<ioBroker.State | ErrorResponse> {
        try {
            return (
                (await this.adapter.getStateAsync(`${id}.${stateId}`)) ??
                this.failure(problem('problemNoValue', stateId))
            );
        } catch (err) {
            this.log.warn(`Device manager: reading ${stateId} failed: ${message(err)}`);
            return this.failure(problem('problemFailed', message(err)));
        }
    }

    /**
     * An error answer for a control, in the system language: dm-gui shows a plain text there.
     * translated() keeps "$&" and similar in an argument literal.
     *
     * @param p why it failed
     */
    private failure(p: Problem): ErrorResponse {
        const text = translated(p);
        return { error: { code: 1, message: text[this.adapter.language] ?? text.en } };
    }
}
