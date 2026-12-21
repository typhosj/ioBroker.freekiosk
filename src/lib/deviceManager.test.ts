import { expect } from 'chai';
import { join } from 'node:path';
import * as I18n from '@iobroker/adapter-core/i18n';
import type { AdapterInstance } from '@iobroker/adapter-core';
import {
    ACTIONS,
    type ActionContext,
    type DeviceDetails,
    type DeviceInfo,
    type DeviceLoadContext,
    type InstanceDetails,
    type JsonFormData,
    type JsonFormSchema,
    type MessageContext,
} from '@iobroker/dm-utils';
import { formNative, problem, translated, validateDevice, type Problem } from './config';
import { statesFor } from './objects';
import {
    ADD_RULE,
    EDIT_RULE,
    FreekioskDeviceManager,
    SLIDE_MS,
    formSchema,
    type TabletHost,
    type TabletView,
} from './deviceManager';

before(() => I18n.init(join(__dirname, '..', '..', 'admin'), 'en'));

type Reply = { kind: 'form' | 'message'; schema?: JsonFormSchema; options?: unknown; text?: unknown };

/**
 * Resolves with the value, or rejects when it is an error.
 *
 * @param value the answer of a fake
 */
function settle<T>(value: T | Error): Promise<T> {
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
}

function fakeContext(
    answers: (JsonFormData | undefined)[],
    failMessage = false,
): { ctx: ActionContext; shown: Reply[] } {
    const shown: Reply[] = [];
    const ctx = {
        showForm: (schema: JsonFormSchema, options?: unknown) => {
            shown.push({ kind: 'form', schema, options });
            return Promise.resolve(answers.shift());
        },
        showMessage: (text: unknown) => {
            shown.push({ kind: 'message', text });
            return settle<void>(failMessage ? new Error('GUI gone') : undefined);
        },
        showConfirmation: () => Promise.resolve(true),
        openProgress: () => Promise.reject(new Error('not used')),
    } satisfies ActionContext;
    return { ctx, shown };
}

type Answer = Problem | undefined | Error;

class FakeHost implements TabletHost {
    public readonly namespace = 'freekiosk.0';
    public readonly language = 'en';
    public readonly calls: { method: string; args: unknown[] }[] = [];
    public readonly replies: Record<string, Answer[]> = {};
    public readonly states: Record<string, ioBroker.State> = {};
    public readonly warns: string[] = [];
    public readonly errors: string[] = [];
    public commandReply: ioBroker.State | Problem | Error = state(true);
    /** getStateAsync rejects for IDs that start with this */
    public failStatesOf?: string;
    public views: TabletView[] = [];
    /** Delays the device manager asked for with setTimeout */
    public readonly timerDelays: number[] = [];
    public readonly log = {
        warn: (m: string): void => void this.warns.push(m),
        error: (m: string): void => void this.errors.push(m),
        info: (): void => undefined,
        debug: (): void => undefined,
        silly: (): void => undefined,
        level: 'info',
    };

    public on(): void {}

    /**
     * Runs the callback right after the current turn, whatever the delay: calls made in one turn
     * still meet one pending timer, and no test waits for the wall clock.
     *
     * @param callback the timer callback
     * @param ms the delay asked for
     */
    public setTimeout(callback: () => void, ms: number): void {
        this.timerDelays.push(ms);
        setImmediate(callback);
    }

    public getStateAsync(id: string): Promise<ioBroker.State | null | undefined> {
        const failed = this.failStatesOf !== undefined && id.startsWith(`${this.failStatesOf}.`);
        return settle(failed ? new Error('db down') : this.states[id]);
    }

    public listTablets(): Promise<TabletView[]> {
        return Promise.resolve(this.views);
    }

    public addTablet(id: string, name: string, native: Record<string, unknown>): Promise<Problem | undefined> {
        return this.answer('addTablet', [id, name, native]);
    }

    public editTablet(id: string, name: string, native: Record<string, unknown>): Promise<Problem | undefined> {
        return this.answer('editTablet', [id, name, native]);
    }

    public setTabletEnabled(id: string, enabled: boolean): Promise<Problem | undefined> {
        return this.answer('setTabletEnabled', [id, enabled]);
    }

    public deleteTablet(id: string): Promise<Problem | undefined> {
        return this.answer('deleteTablet', [id]);
    }

    public sendTabletCommand(
        id: string,
        stateId: string,
        value: ioBroker.StateValue,
    ): Promise<ioBroker.State | Problem> {
        this.calls.push({ method: 'sendTabletCommand', args: [id, stateId, value] });
        return settle(this.commandReply);
    }

    private answer(method: string, args: unknown[]): Promise<Problem | undefined> {
        this.calls.push({ method, args });
        return settle((this.replies[method] ?? []).shift());
    }
}

function state(val: ioBroker.StateValue): ioBroker.State {
    return { val, ack: true, ts: 1, lc: 1, from: 'system.adapter.freekiosk.0', q: 0 };
}

const restNative = { enabled: true, transport: 'rest', host: '192.168.1.50', port: 8080, topicId: 'hall' };

function restView(over: Partial<TabletView> = {}): TabletView {
    return {
        id: 'hall',
        name: 'Hall',
        native: restNative,
        enabled: true,
        device: { id: 'hall', name: 'Hall', transport: 'rest', host: '192.168.1.50', port: 8080 },
        ...over,
    };
}

function mqttView(): TabletView {
    return {
        id: 'kitchen',
        name: 'Kitchen',
        native: { enabled: true, transport: 'mqtt', host: '', port: 8080, topicId: 'kitchen' },
        enabled: true,
        device: { id: 'kitchen', name: 'Kitchen', transport: 'mqtt', topicId: 'kitchen' },
    };
}

interface Internals {
    getInstanceInfo(): InstanceDetails;
    loadDevices(context: DeviceLoadContext<string>): Promise<void>;
    getDeviceDetails(id: string): Promise<DeviceDetails<string>>;
}

function setup(views: TabletView[] = [restView()]): { host: FakeHost; dm: Internals } {
    const host = new FakeHost();
    host.views = views;
    const adapter = host as unknown as AdapterInstance & TabletHost;
    const dm = new FreekioskDeviceManager(adapter) as unknown as Internals;
    return { host, dm };
}

async function cards(dm: Internals): Promise<DeviceInfo<string>[]> {
    const out: DeviceInfo<string>[] = [];
    await dm.loadDevices({ addDevice: d => void out.push(d), setTotalDevices: () => undefined });
    return out;
}

async function runAdd(dm: Internals, ctx: ActionContext): Promise<unknown> {
    const action = dm.getInstanceInfo().actions?.find(a => a.id === 'add');
    if (!action || !('handler' in action) || !action.handler) {
        throw new Error('no add action');
    }
    return action.handler(ctx);
}

async function runAction(dm: Internals, id: string, actionId: string, ctx: ActionContext): Promise<unknown> {
    const card = (await cards(dm)).find(c => c.id === id);
    const action = card?.actions?.find(a => a.id === actionId);
    if (!action || !('handler' in action) || !action.handler) {
        throw new Error(`no action ${actionId} on ${id}`);
    }
    return action.handler(id, ctx);
}

const items = (schema: JsonFormSchema | undefined): Record<string, Record<string, unknown>> =>
    (schema?.items ?? {}) as Record<string, Record<string, unknown>>;

const formData = (reply: Reply): unknown => (reply.options as { data?: unknown }).data;

describe('device manager: add', () => {
    const entered = { name: 'Hall', id: 'hall', transport: 'rest', host: '192.168.1.50', port: 8080, topicId: '' };

    it('adds a valid tablet', async () => {
        const { host, dm } = setup([]);
        const { ctx, shown } = fakeContext([entered]);
        expect(await runAdd(dm, ctx)).to.deep.equal({ refresh: true });
        expect(host.calls).to.deep.equal([
            {
                method: 'addTablet',
                // The whole form: the backend picks and validates the fields.
                args: ['hall', 'Hall', entered],
            },
        ]);
        expect(shown).to.have.length(1);
        const options = shown[0].options as { applyDisabledRule?: string; data?: JsonFormData };
        expect(options.applyDisabledRule).to.equal(ADD_RULE);
        expect(options.data).to.deep.include({ transport: 'rest', port: 8080 });
        expect(items(shown[0].schema)).to.have.property('id');
        expect(items(shown[0].schema)).to.not.have.property('_error');
    });

    it('shows the form again with the entered data and the reason, Cancel changes nothing', async () => {
        const { host, dm } = setup([]);
        host.replies.addTablet = [problem('problemDuplicateId', 'hall'), problem('problemLimit', 50)];
        const { ctx, shown } = fakeContext([entered, { ...entered, id: 'hall2' }, undefined]);
        expect(await runAdd(dm, ctx)).to.deep.equal({ refresh: false });
        expect(shown.map(s => s.kind)).to.deep.equal(['form', 'form', 'form']);
        expect(formData(shown[1])).to.deep.equal(entered);
        expect(items(shown[1].schema)._error.text).to.deep.equal(translated(problem('problemDuplicateId', 'hall')));
        expect((items(shown[1].schema)._error.text as ioBroker.Translated).en).to.equal(
            'Object ID "hall" is already used by another tablet (regardless of case)',
        );
        expect(formData(shown[2])).to.deep.equal({ ...entered, id: 'hall2' });
        expect((items(shown[2].schema)._error.text as ioBroker.Translated).en).to.equal(
            'At most 50 tablets are possible',
        );
        expect(Object.keys(items(shown[2].schema))[0]).to.equal('_error');
        expect(host.calls.map(c => c.method)).to.deep.equal(['addTablet', 'addTablet']);
    });

    it('trims the ID and name before handing them over', async () => {
        const { host, dm } = setup([]);
        const { ctx } = fakeContext([{ ...entered, id: ' hall ', name: ' Hall ' }]);
        await runAdd(dm, ctx);
        expect(host.calls[0].args.slice(0, 2)).to.deep.equal(['hall', 'Hall']);
    });

    it('hands non-string ID and name over as empty, so the backend refuses them', async () => {
        const { host, dm } = setup([]);
        host.replies.addTablet = [problem('problemId')];
        const { ctx } = fakeContext([{ ...entered, id: 5, name: null }, undefined]);
        expect(await runAdd(dm, ctx)).to.deep.equal({ refresh: false });
        expect(host.calls[0].args.slice(0, 2)).to.deep.equal(['', '']);
    });

    it('still answers when the host throws', async () => {
        const { host, dm } = setup([]);
        host.replies.addTablet = [new Error('boom')];
        const { ctx, shown } = fakeContext([entered]);
        expect(await runAdd(dm, ctx)).to.deep.equal({ refresh: false });
        expect(shown.filter(s => s.kind === 'message')).to.have.length(1);
        expect(host.warns).to.have.length(1);
        expect(host.warns[0]).to.match(/^Device manager: add failed: .*boom/);
    });

    it('shows a non-empty message for an error without text, so the dialog closes', async () => {
        const { host, dm } = setup([]);
        host.replies.addTablet = [new Error('')];
        const { ctx, shown } = fakeContext([entered]);
        expect(await runAdd(dm, ctx)).to.deep.equal({ refresh: false });
        expect(shown.filter(s => s.kind === 'message').map(s => s.text)).to.deep.equal([
            translated(problem('problemFailed', 'unknown error')),
        ]);
        expect(host.warns).to.deep.equal(['Device manager: add failed: unknown error']);
    });

    it('still answers when showMessage throws inside the catch', async () => {
        const { host, dm } = setup([]);
        host.replies.addTablet = [new Error('boom')];
        const { ctx } = fakeContext([entered], true);
        expect(await runAdd(dm, ctx)).to.deep.equal({ refresh: false });
        expect(host.warns.length).to.be.at.least(1);
    });
});

describe('device manager: edit', () => {
    it('keeps the inactive fields on a transport switch REST -> MQTT', async () => {
        const { host, dm } = setup();
        const { ctx, shown } = fakeContext([
            { name: 'Hall', transport: 'mqtt', host: '192.168.1.50', port: 8080, topicId: 'hall', _id: 'hall' },
        ]);
        expect(await runAction(dm, 'hall', 'edit', ctx)).to.deep.equal({ refresh: 'devices' });
        expect(host.calls).to.deep.equal([
            {
                method: 'editTablet',
                // The whole form; enabled comes from the stored native, the backend keeps the stored one.
                args: [
                    'hall',
                    'Hall',
                    {
                        enabled: true,
                        name: 'Hall',
                        transport: 'mqtt',
                        host: '192.168.1.50',
                        port: 8080,
                        topicId: 'hall',
                        _id: 'hall',
                    },
                ],
            },
        ]);
        expect(items(shown[0].schema)).to.not.have.property('id');
        const options = shown[0].options as { applyDisabledRule?: string; data?: JsonFormData };
        expect(options.applyDisabledRule).to.equal(EDIT_RULE);
        expect(options.data).to.deep.include({ name: 'Hall', transport: 'rest', host: '192.168.1.50', _id: 'hall' });
    });

    it('shows the form again on a refusal, Cancel answers none', async () => {
        const { host, dm } = setup();
        host.replies.editTablet = [problem('problemDuplicateTopic', 'hall')];
        const answer = { name: 'Hall', transport: 'mqtt', host: '', port: 8080, topicId: 'hall' };
        const { ctx, shown } = fakeContext([answer, undefined]);
        expect(await runAction(dm, 'hall', 'edit', ctx)).to.deep.equal({ refresh: 'none' });
        expect(shown).to.have.length(2);
        expect(formData(shown[1])).to.deep.include(answer);
        expect((items(shown[1].schema)._error.text as ioBroker.Translated).en).to.equal(
            'MQTT topic ID "hall" is already used by another tablet',
        );
        expect(host.calls).to.have.length(1);
    });

    it('fills defaults for a broken native', async () => {
        const { dm } = setup([restView({ native: {}, device: undefined, problem: problem('problemNative') })]);
        const { ctx, shown } = fakeContext([undefined]);
        expect(await runAction(dm, 'hall', 'edit', ctx)).to.deep.equal({ refresh: 'none' });
        expect(formData(shown[0])).to.deep.equal({
            name: 'Hall',
            transport: 'rest',
            host: '',
            port: 8080,
            topicId: '',
            _id: 'hall',
        });
    });

    it('coerces hand-edited fields of the wrong type, so the form rules run', async () => {
        const native = { enabled: true, transport: 'rest', host: 5, port: '8080', topicId: { a: 1 } };
        const { dm } = setup([restView({ native, device: undefined, problem: problem('problemHost') })]);
        const { ctx, shown } = fakeContext([undefined]);
        expect(await runAction(dm, 'hall', 'edit', ctx)).to.deep.equal({ refresh: 'none' });
        const data = formData(shown[0]) as JsonFormData;
        expect(data).to.deep.include({ transport: 'rest', host: '', port: 8080, topicId: '', _id: 'hall' });
        const run = (code: string): unknown => (new Function('data', code) as (d: JsonFormData) => unknown)(data);
        // An empty host disables Apply; nothing throws. Prefixes as in the agreement tests below.
        expect(run(`return ${EDIT_RULE};`)).to.equal(true);
        for (const item of Object.values(items(shown[0].schema))) {
            if (typeof item.validator === 'string') {
                const code = item.validator.includes('return') ? item.validator : `return ${item.validator}`;
                expect(() => run(code), code).not.to.throw();
            }
        }
    });

    it('still answers when the host throws', async () => {
        const { host, dm } = setup();
        host.replies.editTablet = [new Error('boom')];
        const { ctx, shown } = fakeContext([{ name: 'Hall' }]);
        expect(await runAction(dm, 'hall', 'edit', ctx)).to.deep.equal({ refresh: 'none' });
        expect(shown.filter(s => s.kind === 'message')).to.have.length(1);
        expect(host.warns).to.have.length(1);
    });
});

describe('device manager: enable, disable, delete', () => {
    for (const p of [problem('problemDuplicateTopic', 'kitchen'), problem('problemMqttLogin')]) {
        it(`shows a refused enable (${p.key})`, async () => {
            const { host, dm } = setup([{ ...mqttView(), enabled: false }]);
            host.replies.setTabletEnabled = [p];
            const { ctx, shown } = fakeContext([]);
            expect(await runAction(dm, 'kitchen', ACTIONS.ENABLE_DISABLE, ctx)).to.deep.equal({ refresh: 'none' });
            expect(host.calls).to.deep.equal([{ method: 'setTabletEnabled', args: ['kitchen', true] }]);
            expect(shown).to.deep.equal([{ kind: 'message', text: translated(p) }]);
        });
    }

    it('disables', async () => {
        const { host, dm } = setup();
        const { ctx, shown } = fakeContext([]);
        expect(await runAction(dm, 'hall', ACTIONS.ENABLE_DISABLE, ctx)).to.deep.equal({ refresh: 'devices' });
        expect(host.calls).to.deep.equal([{ method: 'setTabletEnabled', args: ['hall', false] }]);
        expect(shown).to.deep.equal([]);
    });

    it('enable still answers when the host throws', async () => {
        const { host, dm } = setup();
        host.replies.setTabletEnabled = [new Error('boom')];
        const { ctx, shown } = fakeContext([]);
        expect(await runAction(dm, 'hall', ACTIONS.ENABLE_DISABLE, ctx)).to.deep.equal({ refresh: 'none' });
        expect(shown).to.have.length(1);
        expect(host.warns).to.have.length(1);
    });

    it('deletes', async () => {
        const { host, dm } = setup();
        const { ctx } = fakeContext([]);
        expect(await runAction(dm, 'hall', 'delete', ctx)).to.deep.equal({ refresh: 'devices' });
        expect(host.calls).to.deep.equal([{ method: 'deleteTablet', args: ['hall'] }]);
    });

    it('shows a refused delete with the bounded list', async () => {
        const { host, dm } = setup();
        const ids = Array.from({ length: 10 }, (_, i) => `freekiosk.0.hall.s${i}`).join(', ');
        host.replies.deleteTablet = [problem('problemKeptCustomMore', ids, '3')];
        const { ctx, shown } = fakeContext([]);
        expect(await runAction(dm, 'hall', 'delete', ctx)).to.deep.equal({ refresh: 'none' });
        expect(shown).to.have.length(1);
        expect((shown[0].text as ioBroker.Translated).en).to.contain('freekiosk.0.hall.s9 and 3 more');
    });

    it('delete still answers when the host and showMessage throw', async () => {
        const { host, dm } = setup();
        host.replies.deleteTablet = [new Error('boom')];
        const { ctx } = fakeContext([], true);
        expect(await runAction(dm, 'hall', 'delete', ctx)).to.deep.equal({ refresh: 'none' });
        expect(host.warns.length).to.be.at.least(1);
    });

    it('marks delete for confirmation', async () => {
        const { dm } = setup();
        const [card] = await cards(dm);
        expect(card.actions?.find(a => a.id === 'delete')?.confirmation).to.equal(true);
    });
});

describe('device manager: cards', () => {
    it('shows host:port, IPv6 in brackets, the topic ID for MQTT', async () => {
        const v6 = restView({
            id: 'v6',
            device: { id: 'v6', name: 'v6', transport: 'rest', host: 'fe80::1', port: 8080 },
        });
        const { dm } = setup([restView(), v6, mqttView()]);
        const ids = (await cards(dm)).map(c => c.identifier);
        expect(ids).to.deep.equal(['192.168.1.50:8080', '[fe80::1]:8080', 'kitchen']);
    });

    it('counts the tablets and mirrors enabled', async () => {
        const { dm } = setup([restView(), { ...mqttView(), enabled: false }]);
        let total = -1;
        const out: DeviceInfo<string>[] = [];
        await dm.loadDevices({ addDevice: d => void out.push(d), setTotalDevices: n => (total = n) });
        expect(total).to.equal(2);
        expect(out.map(c => c.enabled)).to.deep.equal([true, false]);
    });

    it('has switches, sliders and reload when enabled, no controls when disabled', async () => {
        const { host, dm } = setup([restView(), { ...mqttView(), enabled: false }]);
        host.states['hall.screen.on'] = state(true);
        // The last command says off, the tablet reports the screensaver showing: the switch follows the tablet
        host.states['hall.screen.screensaver'] = state(false);
        host.states['hall.screen.screensaverActive'] = state(true);
        host.states['hall.audio.volume'] = state(40);
        host.states['hall.screen.autoBrightness'] = state(false);
        const [enabled, disabled] = await cards(dm);
        expect(enabled.controls?.map(c => c.id)).to.deep.equal([
            'screen',
            'screensaver',
            'brightness',
            'autoBrightness',
            'volume',
            'separator',
            'reload',
        ]);
        expect(enabled.controls?.[0]).to.deep.include({
            type: 'switch',
            label: I18n.getTranslatedObject('Screen on'),
            description: I18n.getTranslatedObject('screenHelp'),
            stateId: 'freekiosk.0.hall.screen.on',
            state: state(true),
        });
        expect(enabled.controls?.[1]).to.deep.include({
            type: 'switch',
            label: I18n.getTranslatedObject('Screensaver on'),
            description: I18n.getTranslatedObject('screensaverHelp'),
            stateId: 'freekiosk.0.hall.screen.screensaverActive',
            state: state(true),
        });
        expect(enabled.controls?.[2]).to.deep.include({
            type: 'slider',
            label: I18n.getTranslatedObject('Brightness'),
            stateId: 'freekiosk.0.hall.screen.brightness',
            state: undefined,
            min: 0,
            max: 100,
            step: 1,
            unit: '%',
        });
        expect(enabled.controls?.[3]).to.deep.include({
            type: 'switch',
            label: I18n.getTranslatedObject('Auto brightness'),
            description: I18n.getTranslatedObject('autoBrightnessHelp'),
            stateId: 'freekiosk.0.hall.screen.autoBrightness',
            state: state(false),
        });
        expect(enabled.controls?.[4]).to.deep.include({
            type: 'slider',
            label: I18n.getTranslatedObject('Volume'),
            stateId: 'freekiosk.0.hall.audio.volume',
            state: state(40),
        });
        expect(enabled.controls?.[5]).to.include({ type: 'divider' });
        expect(enabled.controls?.[6]).to.deep.include({
            type: 'button',
            label: I18n.getTranslatedObject('Reload page'),
            description: I18n.getTranslatedObject('reloadHelp'),
            variant: 'outlined',
        });
        expect(disabled.controls).to.deep.equal([]);
        expect([enabled.hasDetails, disabled.hasDetails]).to.deep.equal([true, true]);
    });

    it('keeps the controls of a tablet that has not started yet or failed to start', async () => {
        // A card loaded during the instance start is not loaded again when the tablet starts.
        const failed = { ...mqttView(), problem: problem('problemStartFailed', 'boom') };
        const broken = restView({ id: 'broken', device: undefined, problem: problem('problemHost') });
        const { dm } = setup([restView(), failed, broken]);
        const [notStarted, failedCard, brokenCard] = await cards(dm);
        expect(notStarted.controls).to.have.length(7);
        expect(failedCard.controls).to.have.length(7);
        expect(brokenCard.controls).to.deep.equal([]);
    });

    it('disables every control while the tablet is offline, but no action', async () => {
        const { dm } = setup([restView(), mqttView()]);
        for (const card of await cards(dm)) {
            expect(card.controls, card.id).to.have.length(7);
            for (const c of card.controls ?? []) {
                expect(c.needsConnection, `${card.id}.${c.id}`).to.equal(true);
            }
            for (const a of card.actions ?? []) {
                expect(a.needsConnection, `${card.id}.${a.id}`).to.equal(undefined);
            }
        }
    });

    it('binds status, model and manufacturer, and offers enable/disable, edit and delete', async () => {
        const { dm } = setup([{ ...restView(), enabled: false }]);
        const [card] = await cards(dm);
        expect(card.status).to.deep.equal({
            connection: {
                stateId: 'freekiosk.0.hall.info.unreachable',
                mapping: { true: 'disconnected', false: 'connected' },
            },
        });
        expect(card.model).to.deep.equal({ stateId: 'freekiosk.0.hall.info.model' });
        expect(card.manufacturer).to.deep.equal({ stateId: 'freekiosk.0.hall.info.manufacturer' });
        expect(card.actions?.map(a => a.id)).to.deep.equal([ACTIONS.ENABLE_DISABLE, 'edit', 'delete']);
    });

    it('shows a problem as warning instead of the connection', async () => {
        const p = problem('problemBroker', 'EADDRINUSE');
        const { dm } = setup([{ ...mqttView(), problem: p }]);
        const [card] = await cards(dm);
        expect(card.status).to.deep.equal({ warning: translated(p) });
        expect(card.identifier).to.equal('kitchen');
    });

    it('shows a configuration error without identifier', async () => {
        const p = problem('problemHost');
        const { dm } = setup([restView({ device: undefined, problem: p })]);
        const [card] = await cards(dm);
        expect(card.identifier).to.equal(undefined);
        expect(card.status).to.deep.equal({ warning: translated(p) });
    });

    it('still makes a card for a tablet whose processing fails', async () => {
        const { host, dm } = setup([restView(), mqttView()]);
        host.failStatesOf = 'hall';
        const out = await cards(dm);
        expect(out.map(c => c.id)).to.deep.equal(['hall', 'kitchen']);
        expect(out[0].status).to.have.property('warning');
        expect(out[0].actions?.map(a => a.id)).to.include('delete');
        expect(out[1].controls?.map(c => c.id)).to.deep.equal([
            'screen',
            'screensaver',
            'brightness',
            'autoBrightness',
            'volume',
            'separator',
            'reload',
        ]);
        expect(host.warns).to.have.length(1);
    });

    it('answers with no cards when the tablets cannot be listed', async () => {
        const { host, dm } = setup();
        host.listTablets = () => Promise.reject(new Error('db down'));
        let total = -1;
        const out: DeviceInfo<string>[] = [];
        await dm.loadDevices({ addDevice: d => void out.push(d), setTotalDevices: n => (total = n) });
        expect(out).to.deep.equal([]);
        expect(total).to.equal(0);
        expect(host.warns).to.have.length(1);
    });
});

describe('device manager: controls', () => {
    type Control = NonNullable<DeviceInfo<string>['controls']>[number];
    async function control(dm: Internals, id: string): Promise<Control> {
        const [card] = await cards(dm);
        const c = card.controls?.find(x => x.id === id);
        if (!c) {
            throw new Error(`no control ${id}`);
        }
        return c;
    }
    const ctx = fakeContext([]).ctx as unknown as MessageContext<string>;

    it('screen handler returns the acknowledged state', async () => {
        const { host, dm } = setup();
        host.commandReply = state(false);
        const c = await control(dm, 'screen');
        expect(await c.handler?.('hall', 'screen', false, ctx)).to.deep.equal(state(false));
        expect(host.calls).to.deep.equal([{ method: 'sendTabletCommand', args: ['hall', 'screen.on', false] }]);
    });

    it('screen handler reports offline as ErrorResponse', async () => {
        const { host, dm } = setup();
        host.commandReply = problem('problemOffline', 'screen.on');
        const c = await control(dm, 'screen');
        expect(await c.handler?.('hall', 'screen', true, ctx)).to.deep.equal({
            error: { code: 1, message: 'Tablet is offline; screen.on not sent' },
        });
    });

    it('keeps replacement patterns of an error text literal', async () => {
        const { host, dm } = setup();
        host.commandReply = problem('problemCommandFailed', 'screen.on', "a $& b $' c");
        const c = await control(dm, 'screen');
        expect(await c.handler?.('hall', 'screen', true, ctx)).to.deep.equal({
            error: { code: 1, message: "screen.on failed: a $& b $' c" },
        });
    });

    it('screensaver sends screen.screensaver and reads screensaverActive', async () => {
        const { host, dm } = setup();
        const c = await control(dm, 'screensaver');
        expect(await c.handler?.('hall', 'screensaver', true, ctx)).to.deep.equal(state(true));
        expect(host.calls).to.deep.equal([{ method: 'sendTabletCommand', args: ['hall', 'screen.screensaver', true] }]);
        host.states['hall.screen.screensaver'] = state(true);
        host.states['hall.screen.screensaverActive'] = state(false);
        expect(await c.getStateHandler?.('hall', 'screensaver', ctx)).to.deep.equal(state(false));
    });

    it('screensaver off wakes the tablet and leaves the automatic screensaver alone', async () => {
        const { host, dm } = setup();
        const c = await control(dm, 'screensaver');
        expect(await c.handler?.('hall', 'screensaver', false, ctx)).to.deep.equal(state(false));
        expect(host.calls).to.deep.equal([{ method: 'sendTabletCommand', args: ['hall', 'commands.wake', true] }]);
    });

    it('screensaver treats anything but true as off, and passes a refused wake through', async () => {
        const { host, dm } = setup();
        host.commandReply = problem('problemOffline', 'commands.wake');
        const c = await control(dm, 'screensaver');
        for (const value of [null, 'true', 1]) {
            expect(await c.handler?.('hall', 'screensaver', value, ctx)).to.deep.equal({
                error: { code: 1, message: 'Tablet is offline; commands.wake not sent' },
            });
        }
        expect(host.calls.map(x => x.args[1])).to.deep.equal(['commands.wake', 'commands.wake', 'commands.wake']);
    });

    it('auto-brightness sends screen.autoBrightness and reads it back', async () => {
        const { host, dm } = setup();
        const c = await control(dm, 'autoBrightness');
        expect(await c.handler?.('hall', 'autoBrightness', true, ctx)).to.deep.equal(state(true));
        expect(host.calls).to.deep.equal([
            { method: 'sendTabletCommand', args: ['hall', 'screen.autoBrightness', true] },
        ]);
        host.states['hall.screen.autoBrightness'] = state(false);
        expect(await c.getStateHandler?.('hall', 'autoBrightness', ctx)).to.deep.equal(state(false));
    });

    it('auto-brightness reports a refused command as ErrorResponse', async () => {
        const { host, dm } = setup();
        host.commandReply = problem('problemOffline', 'screen.autoBrightness');
        const c = await control(dm, 'autoBrightness');
        expect(await c.handler?.('hall', 'autoBrightness', false, ctx)).to.deep.equal({
            error: { code: 1, message: 'Tablet is offline; screen.autoBrightness not sent' },
        });
    });

    it('a slider sends once after a drag, with the last value, and answers every move', async () => {
        const { host, dm } = setup();
        host.commandReply = state(70);
        const c = await control(dm, 'brightness');
        const moves = [10, 0, 100, 70].map(v => Promise.resolve(c.handler?.('hall', 'brightness', v, ctx)));
        expect(host.calls).to.deep.equal([]);
        expect(await Promise.all(moves)).to.deep.equal([state(70), state(70), state(70), state(70)]);
        // One timer of the adapter, which clears it on unload.
        expect(host.timerDelays).to.deep.equal([SLIDE_MS]);
        expect(host.calls).to.deep.equal([{ method: 'sendTabletCommand', args: ['hall', 'screen.brightness', 70] }]);

        // The next drag is a new command
        await c.handler?.('hall', 'brightness', 0, ctx);
        expect(host.calls.map(x => x.args[2])).to.deep.equal([70, 0]);
    });

    it('keeps sliders of different states and tablets apart', async () => {
        const { host, dm } = setup([restView(), mqttView()]);
        const [hall, kitchen] = await cards(dm);
        const find = (card: DeviceInfo<string>, id: string): Control =>
            card.controls?.find(x => x.id === id) as Control;
        await Promise.all([
            find(hall, 'brightness').handler?.('hall', 'brightness', 20, ctx),
            find(hall, 'volume').handler?.('hall', 'volume', 30, ctx),
            find(kitchen, 'volume').handler?.('kitchen', 'volume', 40, ctx),
        ]);
        expect(host.calls.map(x => x.args)).to.have.deep.members([
            ['hall', 'screen.brightness', 20],
            ['hall', 'audio.volume', 30],
            ['kitchen', 'audio.volume', 40],
        ]);
    });

    it('passes an invalid slider value to the adapter and returns its refusal to every move', async () => {
        const { host, dm } = setup();
        host.commandReply = problem('problemCommandInvalid', 'audio.volume', 'out of range');
        const c = await control(dm, 'volume');
        const answers = await Promise.all([50, 101].map(v => Promise.resolve(c.handler?.('hall', 'volume', v, ctx))));
        expect(host.calls).to.deep.equal([{ method: 'sendTabletCommand', args: ['hall', 'audio.volume', 101] }]);
        for (const a of answers) {
            expect(a).to.deep.equal({ error: { code: 1, message: 'audio.volume: out of range; nothing sent' } });
        }
    });

    it('a slider whose command throws still answers', async () => {
        const { host, dm } = setup();
        host.commandReply = new Error('boom');
        const c = await control(dm, 'volume');
        expect(await c.handler?.('hall', 'volume', 5, ctx)).to.have.nested.property('error.code', 1);
        expect(host.warns).to.have.length(1);
    });

    it('reload sends commands.reload', async () => {
        const { host, dm } = setup();
        const c = await control(dm, 'reload');
        expect(await c.handler?.('hall', 'reload', null, ctx)).to.deep.equal(state(true));
        expect(host.calls).to.deep.equal([{ method: 'sendTabletCommand', args: ['hall', 'commands.reload', true] }]);
    });

    it('a throwing command still answers', async () => {
        const { host, dm } = setup();
        host.commandReply = new Error('boom');
        const c = await control(dm, 'reload');
        const r = await c.handler?.('hall', 'reload', null, ctx);
        expect(r).to.have.nested.property('error.code', 1);
        expect(host.warns).to.have.length(1);
    });

    it('getStateHandler returns the current state, or an ErrorResponse when there is none', async () => {
        const { host, dm } = setup();
        const screen = await control(dm, 'screen');
        expect(await screen.getStateHandler?.('hall', 'screen', ctx)).to.deep.equal({
            error: { code: 1, message: 'screen.on has no value yet' },
        });
        host.states['hall.screen.on'] = state(false);
        expect(await screen.getStateHandler?.('hall', 'screen', ctx)).to.deep.equal(state(false));
    });
});

describe('device manager: details', () => {
    type Item = { type: string; label?: unknown; data?: unknown; unit?: unknown; text?: unknown };
    async function items(dm: Internals, id = 'hall'): Promise<Record<string, Item>> {
        const details = await dm.getDeviceDetails(id);
        expect(details.id).to.equal(id);
        expect(details.data).to.equal(undefined); // a name in data would rename the card
        return details.schema.items;
    }

    it('shows the name and the facts, with unit only for a known value', async () => {
        const { host, dm } = setup();
        host.states['hall.info.version'] = state('1.2.3');
        host.states['hall.info.ip'] = state('192.168.1.50');
        host.states['hall.battery.level'] = state(85);
        const got = await items(dm);
        expect(Object.keys(got)).to.deep.equal(['_name', 'info_version', 'info_android', 'info_ip', 'battery_level']);
        expect(got._name).to.include({ type: 'header', text: 'Hall' });
        expect(got.info_version).to.deep.include({
            type: 'staticInfo',
            label: I18n.getTranslatedObject('FreeKiosk version'),
            data: '1.2.3',
        });
        expect(got.info_ip.data).to.equal('192.168.1.50');
        expect(got.battery_level).to.deep.include({ data: '85', unit: '%' });
    });

    it('reads states that both transports create, with their unit', async () => {
        const { host, dm } = setup();
        const keys = Object.keys(await items(dm)).filter(k => k !== '_name');
        for (const key of keys) {
            host.states[`hall.${key.replace('_', '.')}`] = state(1);
        }
        const got = await items(dm);
        for (const transport of ['rest', 'mqtt'] as const) {
            const defs = new Map(statesFor(transport).map(d => [d.id.replace('.', '_'), d]));
            for (const key of keys) {
                expect(defs.has(key), `${transport}: ${key}`).to.equal(true);
                expect(got[key].data, key).to.equal('1');
                expect(got[key].unit, key).to.equal(defs.get(key)?.unit);
            }
        }
    });

    it('shows a dash without unit for a missing, null or empty value', async () => {
        const { host, dm } = setup();
        host.states['hall.info.version'] = state('');
        host.states['hall.battery.level'] = state(null);
        const got = await items(dm);
        for (const key of ['info_version', 'info_android', 'info_ip', 'battery_level']) {
            expect(got[key].data, key).to.equal('—');
        }
        expect(got.battery_level).not.to.have.property('unit');
    });

    it('shows 0 % as a value, not as missing', async () => {
        const { host, dm } = setup();
        host.states['hall.battery.level'] = state(0);
        expect((await items(dm)).battery_level).to.deep.include({ data: '0', unit: '%' });
    });

    it('answers an unknown or hostile ID with a message and reads no state', async () => {
        const { host, dm } = setup();
        const read: string[] = [];
        const getState = host.getStateAsync.bind(host);
        host.getStateAsync = id => (read.push(id), getState(id));
        for (const id of ['nope', '', '../system', 'hall.info']) {
            const got = await items(dm, id);
            expect(Object.keys(got), id).to.deep.equal(['_error']);
            expect(got._error.text).to.deep.equal(translated(problem('problemNotFound', id)));
        }
        expect(read).to.deep.equal([]);
        expect(host.warns).to.deep.equal([]);
    });

    it('still answers with a schema when reading fails', async () => {
        const { host, dm } = setup();
        host.failStatesOf = 'hall';
        const got = await items(dm);
        expect(got._error).to.deep.include({
            type: 'staticText',
            text: translated(problem('problemFailed', 'db down')),
        });
        expect(host.warns).to.have.length(1);

        host.listTablets = () => Promise.reject(new Error('list down'));
        expect((await items(dm))._error.text).to.deep.equal(translated(problem('problemFailed', 'list down')));
    });
});

describe('device manager: forms agree with the backend', () => {
    const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    // dm-gui-components prepends `return` to applyDisabledRule; json-config does it for validators without one.
    const rule = (code: string): ((data: JsonFormData) => unknown) =>
        new Function('data', `return ${code};`) as (data: JsonFormData) => unknown;
    const validator = (code: string): ((data: JsonFormData) => unknown) =>
        new Function('data', code.includes('return') ? code : `return ${code}`) as (data: JsonFormData) => unknown;
    const validators = (withId: boolean): ((data: JsonFormData) => unknown)[] =>
        Object.values(items(formSchema(withId)))
            .map(i => i.validator)
            .filter((v): v is string => typeof v === 'string')
            .map(validator);

    const rest = { name: 'Hall', id: 'hall', transport: 'rest', host: '192.168.1.50', port: 8080, topicId: '' };
    const mqtt = { name: 'Hall', id: 'hall', transport: 'mqtt', host: '', port: 8080, topicId: 'hall' };
    const cases: JsonFormData[] = [
        rest,
        mqtt,
        ...[0, 1, 65535, 65536, 1.5, -1, '8080', null, undefined, Number.NaN].map(port => ({ ...rest, port })),
        ...['a'.repeat(32), 'a'.repeat(33), 'info', 'INFO', 'a.b', '', ' hall ', 'a b', 'ä', undefined].map(id => ({
            ...rest,
            id,
        })),
        ...[
            'tablet.local',
            'fe80::1',
            '::1',
            '::ffff:1.2.3.4',
            'fe80::1%wlan0',
            'http://tablet',
            'tablet/x',
            'tablet:8080',
            '',
            ' 192.168.1.50 ',
            '-bad',
            'bad-',
            `${'a'.repeat(63)}.de`,
            `${'a'.repeat(64)}.de`,
            `${'a.'.repeat(126)}ab`,
            '1::2::3',
            '[::1]',
            'a_b',
            undefined,
        ].map(host => ({ ...rest, host })),
        ...[
            'x'.repeat(64),
            'x'.repeat(65),
            ` ${'x'.repeat(64)} `,
            'Wall Display',
            '',
            'İ'.repeat(32),
            'İ'.repeat(33),
        ].map(topicId => ({ ...mqtt, topicId })),
        { ...mqtt, topicId: '', id: 'a'.repeat(32) },
        { ...mqtt, host: 'http://garbage/%', port: 0 },
        { ...rest, topicId: 'x'.repeat(100) },
        { ...rest, transport: 'foo' },
        { ...rest, transport: undefined },
    ];

    it('ADD_RULE disables Apply exactly when validateDevice refuses', () => {
        const disabled = rule(ADD_RULE);
        for (const data of cases) {
            const refused =
                'problem' in validateDevice(str(data.id), str(data.name), formNative(str(data.id), data, true));
            expect(!!disabled(data), JSON.stringify(data)).to.equal(refused);
        }
    });

    it('the add field validators pass exactly when validateDevice accepts (transport chosen)', () => {
        const checks = validators(true);
        expect(checks).to.have.length(4);
        for (const data of cases.filter(d => d.transport === 'rest' || d.transport === 'mqtt')) {
            const refused =
                'problem' in validateDevice(str(data.id), str(data.name), formNative(str(data.id), data, true));
            expect(
                checks.every(c => c(data) === true),
                JSON.stringify(data),
            ).to.equal(!refused);
        }
    });

    it('EDIT_RULE and the edit validators use the stored ID', () => {
        const disabled = rule(EDIT_RULE);
        const checks = validators(false);
        expect(checks).to.have.length(3);
        for (const data of cases.filter(
            d => typeof d.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(d.id) && d.id !== 'info',
        )) {
            const edit: JsonFormData = { ...data, _id: data.id };
            delete edit.id;
            const refused = 'problem' in validateDevice(String(data.id), 'x', formNative(String(data.id), edit, true));
            expect(!!disabled(edit), JSON.stringify(edit)).to.equal(refused);
            if (edit.transport === 'rest' || edit.transport === 'mqtt') {
                expect(
                    checks.every(c => c(edit) === true),
                    JSON.stringify(edit),
                ).to.equal(!refused);
            }
        }
    });

    it('has the fields in order and never grows from xs to xl', () => {
        const add = items(formSchema(true, translated(problem('problemLimit', 50))));
        expect(Object.keys(add)).to.deep.equal(['_error', 'name', 'id', 'transport', 'host', 'port', 'topicId']);
        expect(Object.keys(items(formSchema(false)))).to.deep.equal(['name', 'transport', 'host', 'port', 'topicId']);
        for (const [key, item] of Object.entries(add)) {
            const widths = ['xs', 'sm', 'md', 'lg', 'xl'].map(k => item[k] as number);
            expect(
                widths.every(w => typeof w === 'number'),
                key,
            ).to.equal(true);
            for (let i = 1; i < widths.length; i++) {
                expect(widths[i], key).to.be.at.most(widths[i - 1]);
            }
            if (typeof item.validator === 'string' && item.validator.includes('return')) {
                expect(item.validator.startsWith('return'), key).to.equal(true);
            }
        }
    });
});
