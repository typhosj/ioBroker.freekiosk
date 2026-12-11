const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { expect } = require('chai');
const mqtt = require('mqtt');
const { tests } = require('@iobroker/testing');
const restStatus = require('./fixtures/rest-status.json');
const mqttState = require('./fixtures/mqtt-state.json');

const DUMP = path.join(os.tmpdir(), 'freekiosk.0.json');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const OLD_JPEG = Buffer.from([0xff, 0xd8, 0xff, 1]);
const NEW_JPEG = Buffer.from([0xff, 0xd8, 0xff, 2]);

function call(fn, ...args) {
    return new Promise((resolve, reject) => fn(...args, (err, result) => (err ? reject(err) : resolve(result))));
}

async function freePort() {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    return port;
}

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(read, expected, timeoutMs) {
    const end = Date.now() + timeoutMs;
    let last;
    while (Date.now() < end) {
        last = await read();
        if (last === expected) {
            return;
        }
        await delay(300);
    }
    expect(last).to.equal(expected);
}

function getObject(harness, id) {
    return call(harness.objects.getObject.bind(harness.objects), id).then(obj => obj ?? null);
}

/**
 * Creates a tablet as an earlier start left it: device, channel and its info.online state of 0.2.0.
 *
 * @param harness integration test harness
 * @param id object ID of the tablet
 * @param custom custom settings of the state, such as history
 */
async function createTablet(harness, id, custom) {
    const setObject = (oid, obj) => call(harness.objects.setObject.bind(harness.objects), oid, obj);
    await setObject(`freekiosk.0.${id}`, { type: 'device', common: { name: id }, native: {} });
    await setObject(`freekiosk.0.${id}.info`, { type: 'channel', common: { name: 'Information' }, native: {} });
    await setObject(`freekiosk.0.${id}.info.online`, {
        type: 'state',
        common: {
            name: 'Tablet reachable',
            type: 'boolean',
            role: 'indicator.reachable',
            read: true,
            write: false,
            ...(custom ? { custom } : {}),
        },
        native: {},
    });
}

/**
 * Creates a tablet as the device manager stores it.
 *
 * @param harness integration test harness
 * @param id object ID of the tablet
 * @param name display name
 * @param native settings of the tablet
 */
function createDevice(harness, id, name, native) {
    return call(harness.objects.setObject.bind(harness.objects), `freekiosk.0.${id}`, {
        type: 'device',
        common: { name },
        native,
    });
}

/**
 * Writes the 0.1.x device table into the instance object. Written directly: changeAdapterConfig turns
 * an array into an object when the instance has no devices key yet.
 *
 * @param harness integration test harness
 * @param devices table rows
 */
async function setDeviceTable(harness, devices) {
    const config = await getObject(harness, 'system.adapter.freekiosk.0');
    config.native.devices = devices;
    await call(harness.objects.setObject.bind(harness.objects), 'system.adapter.freekiosk.0', config);
}

/**
 * Stops and starts the adapter, as js-controller does after the migration. The harness has no
 * js-controller host: it refuses a second start once the adapter stopped, and the adapter refuses to
 * start while its alive state is still true, which the host resets on exit; both are reset here.
 *
 * @param harness integration test harness
 */
async function restartAdapter(harness) {
    await harness.stopAdapter();
    harness._adapterExit = undefined;
    await call(harness.states.setState.bind(harness.states), 'system.adapter.freekiosk.0.alive', {
        val: false,
        ack: true,
    });
    await harness.startAdapterAndWait();
}

const TEST_INSTANCE = 'system.adapter.test.0';
// Above the IDs harness.sendTo uses; pushed directly, since harness.sendTo logs every message.
let messageId = 100_000;

/**
 * Sends one Device Manager message to the adapter and resolves with its reply. Call
 * harness.enableSendTo() once per harness first, so replies reach the test instance.
 *
 * @param harness integration test harness
 * @param command dm:* command
 * @param message message payload
 * @param timeoutMs how long to wait for the reply
 */
function dm(harness, command, message, timeoutMs = 20_000) {
    const id = messageId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            harness.removeListener('stateChange', onReply);
            reject(new Error(`${command}: no reply`));
        }, timeoutMs);
        function onReply(stateId, state) {
            if (stateId === `messagebox.${TEST_INSTANCE}` && state?.callback?.id === id) {
                clearTimeout(timer);
                harness.removeListener('stateChange', onReply);
                resolve(state.message);
            }
        }
        harness.on('stateChange', onReply);
        harness.states.pushMessage(
            'system.adapter.freekiosk.0',
            { command, message, from: TEST_INSTANCE, callback: { message, id, ack: false, time: Date.now() } },
            err => {
                if (err) {
                    clearTimeout(timer);
                    harness.removeListener('stateChange', onReply);
                    reject(err);
                }
            },
        );
    });
}

/**
 * Waits until the Device Manager answers. The adapter creates it in onReady, after the alive state the
 * harness waits for; a message that arrives before has no listener and gets no reply.
 *
 * @param harness integration test harness
 * @returns the instance info
 */
async function deviceManagerReady(harness) {
    const end = Date.now() + 15_000;
    for (;;) {
        try {
            return await dm(harness, 'dm:instanceInfo', {}, 1000);
        } catch (err) {
            if (Date.now() > end) {
                throw err;
            }
        }
    }
}

/**
 * Loads the cards as the Device Manager tab does; device actions and controls need it first.
 *
 * @param harness integration test harness
 * @returns the cards
 */
async function loadDevices(harness) {
    let reply = await dm(harness, 'dm:loadDevices', {});
    const devices = [...reply.add];
    while (reply.next) {
        reply = await dm(harness, 'dm:deviceLoadProgress', reply.next);
        devices.push(...reply.add);
    }
    return devices;
}

/**
 * Answers a form or message of a running action; `data` undefined is Cancel.
 *
 * @param harness integration test harness
 * @param reply the form or message the action sent
 * @param data form data
 */
function answer(harness, reply, data) {
    return dm(harness, 'dm:actionProgress', { origin: reply.origin, data });
}

/** Polling interval of the REST tablets in these tests, in seconds (the adapter's minimum). */
const REST_INTERVAL_S = 5;

/**
 * Sets the instance settings; devices null as after the migration, so no start migrates.
 *
 * @param harness integration test harness
 * @param native settings that differ from the defaults here
 */
async function configure(harness, native) {
    await harness.changeAdapterConfig('freekiosk', {
        native: {
            mqttPort: await freePort(),
            mqttBaseTopic: 'freekiosk',
            mqttUser: '',
            mqttPassword: '',
            restInterval: REST_INTERVAL_S,
            restApiKey: 'k3y',
            devices: null,
            ...native,
        },
    });
}

/**
 * Fake FreeKiosk REST API: answers the status with the fixture, a screenshot with a PNG, everything else
 * with success.
 *
 * @param options test behaviour
 * @param options.statusDelayMs delay of the status answer
 * @param options.holdScreenshots keep screenshot downloads open until release() is called
 * @param options.holdCommands keep command requests (POST) open until release() is called
 * @returns the server, its port, the received requests (`METHOD url`), the aborted ones, the number of
 *     unanswered ones and release(), which answers the held screenshots that are still open
 */
async function restServer({ statusDelayMs = 0, holdScreenshots = false, holdCommands = false } = {}) {
    const requests = [];
    const aborted = [];
    const held = [];
    let pending = 0;
    const server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        req.resume();
        pending++;
        let timer;
        if (req.url === '/api/screenshot') {
            const send = () => res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
            if (holdScreenshots) {
                held.push(() => !res.destroyed && send());
            } else {
                send();
            }
        } else if (holdCommands && req.method === 'POST') {
            held.push(
                () =>
                    !res.destroyed &&
                    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"success":true,"data":{}}'),
            );
        } else {
            const body = JSON.stringify(req.url === '/api/status' ? restStatus : { success: true, data: {} });
            timer = setTimeout(
                () => res.writeHead(200, { 'Content-Type': 'application/json' }).end(body),
                req.url === '/api/status' ? statusDelayMs : 0,
            );
        }
        res.on('close', () => {
            pending--;
            if (!res.writableFinished) {
                clearTimeout(timer);
                aborted.push(`${req.method} ${req.url}`);
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const close = () =>
        new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        });
    const release = () => held.splice(0).forEach(send => send());
    return { server, port: server.address().port, requests, aborted, pending: () => pending, release, close };
}

function restNative(port) {
    return { enabled: true, transport: 'rest', host: '127.0.0.1', port, topicId: '' };
}

function mqttNative(topicId) {
    return { enabled: true, transport: 'mqtt', host: '', port: 8080, topicId };
}

function getState(harness, id) {
    return call(harness.states.getState.bind(harness.states), id);
}

async function objectIds(harness, prefix) {
    const list = await call(harness.objects.getObjectList.bind(harness.objects), {
        startkey: prefix,
        endkey: `${prefix}香`,
    });
    return list.rows.map(row => row.id);
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('migrates an empty device table and tries a busy broker port once', getHarness => {
            it('logs the empty table and one broker error for two MQTT tablets', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const busy = net.createServer();
                await new Promise(resolve => busy.listen(0, resolve));
                try {
                    const mqttPort = busy.address().port;
                    await harness.changeAdapterConfig('freekiosk', {
                        native: { mqttPort, mqttUser: 'iob', mqttPassword: 'secret' },
                    });
                    await setDeviceTable(harness, []);
                    const mqttNative = topicId => ({ enabled: true, transport: 'mqtt', host: '', port: 8080, topicId });
                    await createDevice(harness, 'kitchen', 'Kitchen', mqttNative('kitchen'));
                    await createDevice(harness, 'lobby', 'Lobby', mqttNative('lobby'));

                    await harness.startAdapterAndWait();
                    const instance = () => getObject(harness, 'system.adapter.freekiosk.0');
                    await waitFor(async () => (await instance()).native.devices, null, 15_000);
                    await waitFor(() => harness.hasLog('Device table was empty', 'info'), true, 5_000);
                    expect(harness.hasLog('The tablets moved')).to.equal(false);

                    await restartAdapter(harness);
                    await waitFor(
                        async () => !!(await getObject(harness, 'freekiosk.0.lobby.info.transport')),
                        true,
                        15_000,
                    );
                    await delay(1000);
                    const brokerErrors = harness
                        .getLogs('error')
                        .filter(log => log.message.includes('MQTT broker could not start'));
                    expect(brokerErrors).to.have.length(1);
                    const get = async id => (await call(harness.states.getState.bind(harness.states), id))?.val;
                    expect(await get('freekiosk.0.info.connection')).to.equal(false);
                } finally {
                    await new Promise(resolve => busy.close(resolve));
                }
            });
        });

        suite('migrates the device table', getHarness => {
            it('turns the rows into device objects once and keeps the encrypted settings', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const rest = { enabled: true, transport: 'rest', host: '127.0.0.1', port: 8080, topicId: '' };
                await harness.changeAdapterConfig('freekiosk', {
                    native: { mqttPort: await freePort(), mqttUser: 'iob', mqttPassword: 'secret' },
                });
                const instance = () => getObject(harness, 'system.adapter.freekiosk.0');
                await setDeviceTable(harness, [
                    { ...rest, name: 'Hall', id: 'hall' },
                    { ...rest, enabled: false, name: 'Garage', id: 'garage', host: 'garage.lan' },
                    { ...rest, name: 'Bad', id: 'Bad.ID' },
                    { ...rest, name: 'Hall again', id: 'HALL', host: 'other.lan' },
                    {
                        enabled: true,
                        name: 'Kitchen',
                        id: 'kitchen',
                        transport: 'mqtt',
                        host: '',
                        port: 8080,
                        topicId: 'Kitchen Wall',
                    },
                ]);
                // Kept by 0.1.x because of its history settings, with the empty native 0.1.x wrote.
                await createTablet(harness, 'cellar', { 'history.0': { enabled: true } });
                const password = (await instance()).native.mqttPassword;
                expect(password).to.be.a('string').and.not.equal('').and.not.equal('secret');

                await harness.startAdapterAndWait();
                await waitFor(async () => (await instance()).native.devices, null, 15_000);
                const hall = await getObject(harness, 'freekiosk.0.hall');
                expect(hall?.type).to.equal('device');
                expect(hall?.common.name).to.equal('Hall');
                expect(hall?.native).to.deep.equal({
                    enabled: true,
                    transport: 'rest',
                    host: '127.0.0.1',
                    port: 8080,
                    topicId: 'hall',
                });
                expect((await getObject(harness, 'freekiosk.0.garage'))?.native.enabled).to.equal(false);
                expect((await getObject(harness, 'freekiosk.0.kitchen'))?.native.topicId).to.equal('kitchen_wall');
                expect(await getObject(harness, 'freekiosk.0.Bad.ID')).to.equal(null);
                expect(await getObject(harness, 'freekiosk.0.HALL')).to.equal(null);
                // Not in the table, so 0.1.x did not run it: disabled, so it does not keep info.connection false.
                expect((await getObject(harness, 'freekiosk.0.cellar'))?.native).to.deep.equal({ enabled: false });
                expect(harness.hasLog('Tablet "cellar" was not in the device table', 'info')).to.equal(true);
                // Only the table was written: the encrypted password is the same string as before.
                expect((await instance()).native.mqttPassword).to.equal(password);
                // The migration run starts no tablet; js-controller restarts the instance.
                expect(await getObject(harness, 'freekiosk.0.hall.info.transport')).to.equal(null);

                expect(harness.hasLog('The tablets moved', 'info')).to.equal(true);

                await restartAdapter(harness);
                await waitFor(
                    async () => !!(await getObject(harness, 'freekiosk.0.hall.info.transport')),
                    true,
                    15_000,
                );
                expect((await instance()).native.devices).to.equal(null);
                // A tablet with a broken native neither breaks the start nor gets deleted.
                const kept = await getObject(harness, 'freekiosk.0.cellar.info.online');
                expect(kept?.common.custom).to.deep.equal({ 'history.0': { enabled: true } });
                expect(await getObject(harness, 'freekiosk.0.cellar.info.transport')).to.equal(null);
                expect(harness.hasLog('cellar: ', 'error')).to.equal(false);
            });
        });

        suite('talks to a REST and an MQTT tablet', getHarness => {
            let server;
            const requests = [];
            // Front camera: the first photo is slow and old, every later one fast and new.
            const photos = { count: 0, active: 0, maxActive: 0 };

            before(async () => {
                server = http.createServer((req, res) => {
                    let body = '';
                    req.on('data', chunk => (body += chunk));
                    req.on('end', () => {
                        requests.push(`${req.method} ${req.url} ${body}`);
                        if (req.url === '/api/screenshot') {
                            res.writeHead(200, { 'Content-Type': 'image/png' }).end(PNG);
                        } else if (req.url === '/api/camera/photo?camera=front') {
                            const first = photos.count++ === 0;
                            photos.active++;
                            photos.maxActive = Math.max(photos.maxActive, photos.active);
                            setTimeout(
                                () => {
                                    photos.active--;
                                    res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(
                                        first ? OLD_JPEG : NEW_JPEG,
                                    );
                                },
                                first ? 1500 : 0,
                            );
                        } else if (req.url === '/api/reboot') {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, error: 'Remote control is disabled' }));
                        } else {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(
                                JSON.stringify(req.url === '/api/status' ? restStatus : { success: true, data: {} }),
                            );
                        }
                    });
                });
                await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            });
            after(() => server.close());

            it('creates objects, maps status, sends commands and writes a dump', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                const mqttPort = await freePort();
                await harness.changeAdapterConfig('freekiosk', {
                    native: {
                        mqttPort,
                        mqttBaseTopic: 'freekiosk',
                        mqttUser: 'iob',
                        mqttPassword: 'secret',
                        restInterval: 5,
                        restApiKey: 'k3y',
                        // As after the migration. A test directory reused from 0.1.x keeps devices: [] in
                        // the adapter object, and every new instance would migrate that empty table first.
                        devices: null,
                    },
                });
                // Differs-from-plain only shows that something was encrypted; the real proof of correct
                // encryption and decryption is the accepted REST key and the MQTT login further down.
                const stored = await call(
                    harness.objects.getObject.bind(harness.objects),
                    'system.adapter.freekiosk.0',
                );
                expect(stored.native.mqttPassword).to.be.a('string').and.not.equal('').and.not.equal('secret');
                expect(stored.native.restApiKey).to.be.a('string').and.not.equal('').and.not.equal('k3y');
                const hallNative = {
                    enabled: true,
                    transport: 'rest',
                    host: '127.0.0.1',
                    port: server.address().port,
                    topicId: 'hall',
                };
                await createDevice(harness, 'hall', 'Hall', hallNative);
                await createDevice(harness, 'kitchen', 'Kitchen', {
                    enabled: true,
                    transport: 'mqtt',
                    host: '',
                    port: 8080,
                    topicId: 'kitchen',
                });
                // Leftovers of an earlier version: an MQTT-only state of a tablet now on REST, and a state
                // with outdated metadata.
                const setObject = (id, obj) => call(harness.objects.setObject.bind(harness.objects), id, obj);
                const stale = {
                    type: 'state',
                    common: { name: 'x', type: 'boolean', role: 'state', read: true, write: false },
                    native: {},
                };
                await setObject('freekiosk.0.hall.sensors.motion', stale);
                await setObject('freekiosk.0.hall.sensors.motionAlwaysOn', {
                    ...stale,
                    common: { ...stale.common, custom: { 'history.0': { enabled: true } } },
                });
                await setObject('freekiosk.0.hall.battery.level', {
                    ...stale,
                    common: { ...stale.common, type: 'number' },
                });
                await harness.startAdapterAndWait();
                const get = async id => (await call(harness.states.getState.bind(harness.states), id))?.val;
                const ackOf = async id => (await call(harness.states.getState.bind(harness.states), id))?.ack;
                const set = (id, val) => call(harness.states.setState.bind(harness.states), id, { val, ack: false });

                await waitFor(() => get('freekiosk.0.hall.battery.level'), restStatus.data.battery.level, 15_000);
                expect(await get('freekiosk.0.hall.info.unreachable')).to.equal(false);
                const level = await call(
                    harness.objects.getObject.bind(harness.objects),
                    'freekiosk.0.hall.battery.level',
                );
                expect(level.common).to.include({ role: 'value.battery', unit: '%', name: 'Battery level' });
                // The start leaves name and settings of the device object as stored.
                const hall = await getObject(harness, 'freekiosk.0.hall');
                expect(hall?.common.name).to.equal('Hall');
                expect(hall?.native).to.deep.equal(hallNative);

                // REST screenshot: downloaded, stored as PNG, path and time set, button acknowledged.
                await set('freekiosk.0.hall.commands.screenshot', true);
                await waitFor(
                    () => get('freekiosk.0.hall.images.screenshot'),
                    '/freekiosk.0/hall/screenshot.png',
                    10_000,
                );
                const file = await call(
                    harness.objects.readFile.bind(harness.objects),
                    'freekiosk.0',
                    'hall/screenshot.png',
                );
                expect(Buffer.from(file)).to.deep.equal(PNG);
                expect(await get('freekiosk.0.hall.images.screenshotTime')).to.be.a('number');
                expect(await ackOf('freekiosk.0.hall.commands.screenshot')).to.equal(true);

                // REST photos: one download per kind at a time, presses during it collapse into one more,
                // so the slow older photo cannot overwrite the newer one.
                await set('freekiosk.0.hall.commands.cameraFront', true);
                await waitFor(async () => photos.active, 1, 5_000);
                await set('freekiosk.0.hall.commands.cameraFront', true);
                await set('freekiosk.0.hall.commands.cameraFront', true);
                await waitFor(async () => photos.count === 2 && photos.active === 0, true, 10_000);
                await waitFor(async () => ackOf('freekiosk.0.hall.commands.cameraFront'), true, 5_000);
                await delay(1000); // no further download may follow
                const photo = await call(
                    harness.objects.readFile.bind(harness.objects),
                    'freekiosk.0',
                    'hall/cameraFront.jpg',
                );
                expect(Buffer.from(photo)).to.deep.equal(NEW_JPEG);
                expect(photos).to.include({ count: 2, maxActive: 1 });

                // REST 403: sent, refused, not acknowledged.
                await set('freekiosk.0.hall.commands.reboot', true);
                await waitFor(async () => requests.some(r => r.startsWith('POST /api/reboot')), true, 10_000);
                await delay(1000);
                expect(await ackOf('freekiosk.0.hall.commands.reboot')).to.equal(false);

                const tablet = await mqtt.connectAsync(`mqtt://127.0.0.1:${mqttPort}`, {
                    username: 'iob',
                    password: 'secret',
                    reconnectPeriod: 0,
                });
                try {
                    await tablet.publishAsync('freekiosk/kitchen/availability', 'online', { qos: 1, retain: true });
                    await tablet.publishAsync('freekiosk/kitchen/state', JSON.stringify(mqttState), { retain: true });
                    await waitFor(() => get('freekiosk.0.kitchen.sensors.motion'), true, 10_000);
                    await waitFor(() => get('freekiosk.0.info.connection'), true, 10_000);
                    // Without the set/# subscription ("Allow remote control" off) a command is not acknowledged.
                    await set('freekiosk.0.kitchen.audio.volume', 10);
                    await delay(1000);
                    expect(await ackOf('freekiosk.0.kitchen.audio.volume')).to.equal(false);
                    await tablet.subscribeAsync('freekiosk/kitchen/set/#');

                    await set('freekiosk.0.hall.screen.brightness', 40);
                    await waitFor(async () => requests.includes('POST /api/brightness {"value":40}'), true, 10_000);
                    const received = new Promise(resolve =>
                        tablet.once('message', (topic, payload) => resolve(`${topic} ${payload}`)),
                    );
                    await set('freekiosk.0.kitchen.screen.on', false);
                    expect(await received).to.equal('freekiosk/kitchen/set/screen OFF');
                    await waitFor(
                        async () =>
                            (await call(harness.states.getState.bind(harness.states), 'freekiosk.0.kitchen.screen.on'))
                                ?.ack,
                        true,
                        5_000,
                    );

                    // Image capture over MQTT: FreeKiosk publishes only enabled streams. The fixture has the
                    // screenshot stream on and the camera stream off, so only the screenshot goes out.
                    expect(await get('freekiosk.0.kitchen.images.screenshotEnabled')).to.equal(true);
                    expect(await get('freekiosk.0.kitchen.images.cameraEnabled')).to.equal(false);
                    const captures = [];
                    tablet.on('message', topic => captures.push(topic));
                    await set('freekiosk.0.kitchen.commands.cameraFront', true);
                    await set('freekiosk.0.kitchen.commands.screenshot', true);
                    await waitFor(async () => captures.length, 1, 5_000);
                    await delay(1000);
                    expect(captures).to.deep.equal(['freekiosk/kitchen/set/screenshot_capture']);
                    expect(await ackOf('freekiosk.0.kitchen.commands.cameraFront')).to.equal(false);
                    expect(await ackOf('freekiosk.0.kitchen.commands.screenshot')).to.equal(true);
                } finally {
                    tablet.end(true);
                }
                await waitFor(() => get('freekiosk.0.kitchen.info.unreachable'), true, 10_000);
                expect(await get('freekiosk.0.info.connection')).to.equal(false);
                // Offline: dropped, not acknowledged.
                await set('freekiosk.0.kitchen.screen.on', true);
                await delay(1000);
                expect(await ackOf('freekiosk.0.kitchen.screen.on')).to.equal(false);

                const list = await call(harness.objects.getObjectList.bind(harness.objects), {
                    startkey: 'freekiosk.0.',
                    endkey: 'freekiosk.0.香',
                });
                const dump = {};
                for (const row of list.rows) {
                    dump[row.id] = row.value;
                }
                fs.writeFileSync(DUMP, JSON.stringify(dump, null, 2));
                expect(dump).to.have.property('freekiosk.0.kitchen.sensors.motion');
                expect(dump).not.to.have.property('freekiosk.0.hall.sensors.motion');
                expect(dump['freekiosk.0.hall.sensors.motionAlwaysOn']?.common.custom).to.deep.equal({
                    'history.0': { enabled: true },
                });
            });
        });

        suite('Device Manager actions', getHarness => {
            let rest;
            before(async () => (rest = await restServer()));
            after(() => rest.close());

            it('adds, refuses, edits, deletes and keeps tablets through the device manager', async function () {
                this.timeout(180_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val;
                const set = (id, val) => call(harness.states.setState.bind(harness.states), id, { val, ack: false });
                await configure(harness, {});
                // Kept by 0.1.x because of history settings: a card with a configuration error.
                await createTablet(harness, 'cellar', { 'history.0': { enabled: true } });
                // A card that goes stale: its device object disappears after the cards were loaded.
                await createTablet(harness, 'ghost');
                await harness.enableSendTo();
                await harness.startAdapterAndWait();

                const info = await deviceManagerReady(harness);
                expect(info.actions.map(a => a.id)).to.deep.equal(['add']);

                // Add a REST tablet: it runs at once, without a restart.
                let reply = await dm(harness, 'dm:instanceAction', { actionId: 'add' });
                expect(reply.type).to.equal('form');
                expect(reply.form.schema.items).not.to.have.property('_error');
                const hallForm = {
                    name: 'Hall',
                    id: 'hall',
                    transport: 'rest',
                    host: '127.0.0.1',
                    port: rest.port,
                    topicId: '',
                };
                reply = await answer(harness, reply, hallForm);
                expect(reply).to.include({ type: 'result' });
                expect(reply.result).to.deep.equal({ refresh: true });
                const hall = await getObject(harness, 'freekiosk.0.hall');
                expect(hall?.type).to.equal('device');
                expect(hall?.common.name).to.equal('Hall');
                expect(hall?.native).to.deep.equal({ ...restNative(rest.port), topicId: 'hall' });
                await waitFor(() => get('freekiosk.0.hall.battery.level'), restStatus.data.battery.level, 15_000);
                // An image, so the tablet has a file folder to delete later.
                await set('freekiosk.0.hall.commands.screenshot', true);
                await waitFor(
                    () => get('freekiosk.0.hall.images.screenshot'),
                    '/freekiosk.0/hall/screenshot.png',
                    10_000,
                );

                // An MQTT tablet without broker login: the form comes back with the reason, Cancel ends it.
                reply = await dm(harness, 'dm:instanceAction', { actionId: 'add' });
                const kitchenForm = { name: 'Kitchen', id: 'kitchen', transport: 'mqtt', topicId: 'kitchen' };
                reply = await answer(harness, reply, kitchenForm);
                expect(reply.type).to.equal('form');
                expect(reply.form.schema.items._error.text.en).to.equal(
                    'MQTT tablets need the broker user and password; fill them in on the MQTT tab first',
                );
                expect(reply.form.data).to.include(kitchenForm);
                reply = await answer(harness, reply, undefined);
                expect(reply.result).to.deep.equal({ refresh: false });
                expect(await getObject(harness, 'freekiosk.0.kitchen')).to.equal(null);

                // Valid MQTT settings take a restart, as the Save button of the MQTT tab does.
                const mqttPort = await freePort();
                await harness.changeAdapterConfig('freekiosk', {
                    native: { mqttPort, mqttUser: 'iob', mqttPassword: 'secret' },
                });
                await restartAdapter(harness);
                await deviceManagerReady(harness);
                await waitFor(() => get('freekiosk.0.hall.info.unreachable'), false, 15_000);
                let cards = await loadDevices(harness);
                expect(cards.map(c => c.id).sort()).to.deep.equal(['cellar', 'ghost', 'hall']);

                // Edit REST -> MQTT: polling stops, MQTT-only states appear, MQTT updates the tablet.
                reply = await dm(harness, 'dm:deviceAction', { deviceId: 'hall', actionId: 'edit' });
                expect(reply.type).to.equal('form');
                expect(reply.form.data).to.include({ name: 'Hall', transport: 'rest', port: rest.port });
                reply = await answer(harness, reply, { ...reply.form.data, transport: 'mqtt', topicId: 'kitchen' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                expect((await getObject(harness, 'freekiosk.0.hall'))?.native).to.deep.equal({
                    ...restNative(rest.port),
                    transport: 'mqtt',
                    topicId: 'kitchen',
                });
                const polls = () => rest.requests.filter(r => r === 'GET /api/status').length;
                const pollsAfterEdit = polls();
                expect(await getObject(harness, 'freekiosk.0.hall.sensors.motion')).not.to.equal(null);

                const tablet = await mqtt.connectAsync(`mqtt://127.0.0.1:${mqttPort}`, {
                    username: 'iob',
                    password: 'secret',
                    reconnectPeriod: 0,
                });
                const closed = new Promise(resolve => tablet.once('close', resolve));
                try {
                    await tablet.publishAsync('freekiosk/kitchen/availability', 'online', { qos: 1 });
                    await tablet.publishAsync('freekiosk/kitchen/state', JSON.stringify(mqttState), { qos: 1 });
                    await waitFor(() => get('freekiosk.0.hall.battery.level'), mqttState.battery.level, 10_000);
                    expect(await get('freekiosk.0.hall.sensors.motion')).to.equal(true);
                    await waitFor(() => get('freekiosk.0.hall.info.unreachable'), false, 5_000);

                    // Writable states now go to MQTT, not to the REST API.
                    await tablet.subscribeAsync('freekiosk/kitchen/set/#');
                    const received = new Promise(resolve =>
                        tablet.once('message', (topic, payload) => resolve(`${topic} ${payload}`)),
                    );
                    await set('freekiosk.0.hall.screen.on', false);
                    expect(await received).to.equal('freekiosk/kitchen/set/screen OFF');
                    await waitFor(
                        async () => (await getState(harness, 'freekiosk.0.hall.screen.on'))?.ack,
                        true,
                        5_000,
                    );

                    // Two polling intervals without a REST request.
                    await delay((2 * REST_INTERVAL_S + 1) * 1000);
                    expect(polls()).to.equal(pollsAfterEdit);
                    expect(rest.requests.filter(r => r.startsWith('POST /api/screen'))).to.deep.equal([]);

                    // Edit MQTT -> REST, as the GUI does after a refresh: the old topic's client is dropped.
                    await loadDevices(harness);
                    reply = await dm(harness, 'dm:deviceAction', { deviceId: 'hall', actionId: 'edit' });
                    expect(reply.form.data).to.include({ transport: 'mqtt', topicId: 'kitchen' });
                    reply = await answer(harness, reply, { ...reply.form.data, transport: 'rest' });
                    expect(reply.result).to.deep.equal({ refresh: 'devices' });
                    await closed;
                } finally {
                    tablet.end(true);
                }
                // Polling is back; the topic ID stays stored for a switch back to MQTT.
                await waitFor(() => get('freekiosk.0.hall.battery.level'), restStatus.data.battery.level, 15_000);
                expect((await getObject(harness, 'freekiosk.0.hall'))?.native).to.deep.equal({
                    ...restNative(rest.port),
                    topicId: 'kitchen',
                });

                // The old topic ID is unknown now: no command subscription, its status changes nothing,
                // and a command goes to the REST API instead.
                const probe = await mqtt.connectAsync(`mqtt://127.0.0.1:${mqttPort}`, {
                    username: 'iob',
                    password: 'secret',
                    reconnectPeriod: 0,
                });
                try {
                    // The broker answers SUBACK 128 (refused); mqtt.js rejects on it.
                    const subscribed = await probe.subscribeAsync('freekiosk/kitchen/set/#').then(
                        () => 'granted',
                        err => err.message,
                    );
                    expect(subscribed).to.equal('Subscribe error: Unspecified error');
                    const commands = [];
                    probe.on('message', topic => commands.push(topic));
                    const stale = { ...mqttState, battery: { ...mqttState.battery, level: 33 } };
                    await probe.publishAsync('freekiosk/kitchen/state', JSON.stringify(stale), { qos: 1 });
                    await waitFor(
                        () => harness.hasLog('Tablet "kitchen" connected but is unknown', 'info'),
                        true,
                        5_000,
                    );
                    await set('freekiosk.0.hall.screen.on', true);
                    await waitFor(async () => rest.requests.includes('POST /api/screen/on'), true, 10_000);
                    await delay(1000);
                    expect(commands).to.deep.equal([]);
                    expect(await get('freekiosk.0.hall.battery.level')).to.equal(restStatus.data.battery.level);
                } finally {
                    probe.end(true);
                }

                // Delete: objects and image folder gone.
                await loadDevices(harness);
                reply = await dm(harness, 'dm:deviceAction', { deviceId: 'hall', actionId: 'delete' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                expect(await objectIds(harness, 'freekiosk.0.hall')).to.deep.equal([]);
                expect(await harness.objects.fileExists('freekiosk.0', 'hall/screenshot.png')).to.equal(false);

                // Refused because of custom settings: the reason names the state, nothing is deleted.
                reply = await dm(harness, 'dm:deviceAction', { deviceId: 'cellar', actionId: 'delete' });
                expect(reply.type).to.equal('message');
                expect(reply.message.en).to.include('freekiosk.0.cellar.info.online');
                reply = await answer(harness, reply, undefined);
                expect(reply.result).to.deep.equal({ refresh: 'none' });
                expect(await getObject(harness, 'freekiosk.0.cellar')).not.to.equal(null);
                expect(await getObject(harness, 'freekiosk.0.cellar.info.online')).not.to.equal(null);

                // Not a loaded device: dm-utils' loaded-device check refuses it before deleteTablet is
                // called, so this proves only that nothing is deleted; the stale card below reaches the
                // adapter's own guard.
                reply = await dm(harness, 'dm:deviceAction', { deviceId: 'info', actionId: 'delete' });
                expect(reply.result.error.message).to.include('unknown device');
                expect(await getObject(harness, 'freekiosk.0.info.connection')).not.to.equal(null);

                // A stale card whose device object is gone: the adapter itself refuses and keeps the rest.
                await call(harness.objects.delObject.bind(harness.objects), 'freekiosk.0.ghost');
                reply = await dm(harness, 'dm:deviceAction', { deviceId: 'ghost', actionId: 'delete' });
                expect(reply.type).to.equal('message');
                expect(reply.message.en).to.equal('Tablet "ghost" no longer exists');
                reply = await answer(harness, reply, undefined);
                expect(reply.result).to.deep.equal({ refresh: 'none' });
                expect(await getObject(harness, 'freekiosk.0.ghost.info.online')).not.to.equal(null);

                cards = await loadDevices(harness);
                expect(cards.map(c => c.id)).to.deep.equal(['cellar']);
            });
        });

        suite('update from 0.2.0: info.online', getHarness => {
            let rest;
            before(async () => (rest = await restServer()));
            after(() => rest.close());

            it('deletes info.online, keeps it with custom settings and writes info.unreachable', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val;
                await configure(harness, {});
                await createTablet(harness, 'plain');
                await createTablet(harness, 'logged', { 'history.0': { enabled: true } });
                await createDevice(harness, 'plain', 'Plain', restNative(rest.port));
                await createDevice(harness, 'logged', 'Logged', restNative(rest.port));
                await harness.startAdapterAndWait();

                await waitFor(() => get('freekiosk.0.plain.info.unreachable'), false, 15_000);
                await waitFor(() => get('freekiosk.0.logged.info.unreachable'), false, 15_000);
                expect(await getObject(harness, 'freekiosk.0.plain.info.online')).to.equal(null);
                const kept = await getObject(harness, 'freekiosk.0.logged.info.online');
                expect(kept?.common.custom).to.deep.equal({ 'history.0': { enabled: true } });
                expect(
                    harness.hasLog(
                        'freekiosk.0.logged.info.online is replaced by freekiosk.0.logged.info.unreachable',
                        'warn',
                    ),
                ).to.equal(true);
                expect(harness.hasLog('freekiosk.0.plain.info.online', 'warn')).to.equal(false);
            });
        });

        suite('Device Manager controls', getHarness => {
            let rest;
            before(async () => (rest = await restServer()));
            after(() => rest.close());

            it('switches the screen, reports offline and shows the version in the details', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val;
                await configure(harness, {});
                await createDevice(harness, 'hall', 'Hall', { ...restNative(rest.port), topicId: 'hall' });
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);
                await waitFor(() => get('freekiosk.0.hall.info.unreachable'), false, 15_000);
                const [card] = await loadDevices(harness);
                expect(card.controls.map(c => c.id)).to.deep.equal([
                    'screen',
                    'screensaver',
                    'brightness',
                    'autoBrightness',
                    'volume',
                    'separator',
                    'reload',
                ]);
                expect(card.hasDetails).to.equal(true);
                expect(card.identifier).to.equal(`127.0.0.1:${rest.port}`);

                let reply = await dm(harness, 'dm:deviceControl', {
                    deviceId: 'hall',
                    controlId: 'screen',
                    state: false,
                });
                expect(rest.requests).to.include('POST /api/screen/off');
                expect(reply.result).to.include({ deviceId: 'hall', controlId: 'screen' });
                expect(reply.result.state).to.include({ val: false, ack: true });

                reply = await dm(harness, 'dm:deviceControl', { deviceId: 'hall', controlId: 'brightness', state: 30 });
                expect(reply.result.state).to.include({ val: 30, ack: true });
                expect(rest.requests.filter(r => r.startsWith('POST /api/brightness'))).to.have.length(1);

                reply = await dm(harness, 'dm:deviceControl', {
                    deviceId: 'hall',
                    controlId: 'autoBrightness',
                    state: true,
                });
                expect(reply.result.state).to.include({ val: true, ack: true });
                expect(rest.requests).to.include('POST /api/autoBrightness/enable');

                reply = await dm(harness, 'dm:deviceControl', {
                    deviceId: 'hall',
                    controlId: 'screensaver',
                    state: false,
                });
                expect(reply.result.state).to.include({ val: false });
                expect(rest.requests).to.include('POST /api/wake');
                expect(rest.requests).not.to.include('POST /api/screensaver/off');

                reply = await dm(harness, 'dm:deviceControlState', { deviceId: 'hall', controlId: 'screensaver' });
                expect(reply.result.state.val).to.equal(restStatus.data.screen.screensaverActive);

                const details = await dm(harness, 'dm:deviceDetails', 'hall');
                expect(details.schema.items.info_version.data).to.equal(restStatus.data.device.version);
                expect(details.schema.items.battery_level).to.include({
                    data: String(restStatus.data.battery.level),
                    unit: '%',
                });

                await rest.close();
                await waitFor(() => get('freekiosk.0.hall.info.unreachable'), true, 15_000);
                const before = rest.requests.length;
                reply = await dm(harness, 'dm:deviceControl', { deviceId: 'hall', controlId: 'screen', state: true });
                expect(reply.result.error.message).to.include('offline');
                expect(rest.requests).to.have.length(before);
            });
        });

        suite('runtime: disabling aborts an in-flight request', getHarness => {
            let rest;
            before(async () => (rest = await restServer({ statusDelayMs: 3000 })));
            after(() => rest.close());

            it('closes the request and writes nothing after the action returned', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await configure(harness, {});
                await createDevice(harness, 'slow', 'Slow', restNative(rest.port));
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);
                await loadDevices(harness);
                await waitFor(async () => rest.pending(), 1, 15_000);

                const reply = await dm(harness, 'dm:deviceAction', { deviceId: 'slow', actionId: 'enable/disable' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                const written = [];
                const onState = id => id.startsWith('freekiosk.0.slow.') && written.push(id);
                harness.on('stateChange', onState);
                try {
                    await waitFor(async () => rest.aborted.length, 1, 5_000);
                    expect(rest.aborted).to.deep.equal(['GET /api/status']);
                    await delay(4000); // past the moment the status would have arrived
                    expect(written).to.deep.equal([]);
                } finally {
                    harness.removeListener('stateChange', onState);
                }
                expect((await getObject(harness, 'freekiosk.0.slow'))?.native.enabled).to.equal(false);
                expect((await getState(harness, 'freekiosk.0.slow.info.unreachable'))?.val).to.equal(true);
                expect((await getState(harness, 'freekiosk.0.info.connection'))?.val).to.equal(false);
            });
        });

        suite('runtime: broken tablets do not stop the others', getHarness => {
            let rest;
            before(async () => (rest = await restServer()));
            after(() => rest.close());

            it('runs the valid tablet and counts only enabled broken ones', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val;
                await configure(harness, {});
                await createDevice(harness, 'valid', 'Valid', restNative(rest.port));
                // A start that fails without a test hook: a REST tablet deletes its MQTT-only states, and
                // js-controller refuses delObject for an object with common.dontDelete ("not deletable").
                await createDevice(harness, 'failing', 'Failing', restNative(rest.port));
                await call(harness.objects.setObject.bind(harness.objects), 'freekiosk.0.failing.sensors.motion', {
                    type: 'state',
                    common: { name: 'x', type: 'boolean', role: 'state', read: true, write: false, dontDelete: true },
                    native: {},
                });
                await createDevice(harness, 'nulled', 'Nulled', null);
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);

                await waitFor(() => get('freekiosk.0.valid.battery.level'), restStatus.data.battery.level, 15_000);
                await waitFor(() => harness.hasLog('Failing: Start failed', 'error'), true, 5_000);
                expect(await get('freekiosk.0.valid.info.unreachable')).to.equal(false);
                expect(await get('freekiosk.0.info.connection')).to.equal(false);
                const cards = Object.fromEntries((await loadDevices(harness)).map(c => [c.id, c]));
                expect(cards.failing.status.warning.en).to.match(/^Start failed: /);
                expect(cards.failing.controls).to.have.length(7);
                expect(cards.nulled.controls).to.deep.equal([]);
                expect(cards.nulled.enabled).to.equal(true);
                expect(cards.nulled.status).to.have.property('warning');
                expect(cards.valid.status).not.to.have.property('warning');

                for (const deviceId of ['failing', 'nulled']) {
                    const reply = await dm(harness, 'dm:deviceAction', { deviceId, actionId: 'enable/disable' });
                    expect(reply.result).to.deep.equal({ refresh: 'devices' });
                }
                expect((await getObject(harness, 'freekiosk.0.nulled'))?.native).to.deep.equal({ enabled: false });
                await waitFor(() => get('freekiosk.0.info.connection'), true, 5_000);
                // The broken ones neither run nor block the valid one.
                expect(await get('freekiosk.0.valid.info.unreachable')).to.equal(false);
            });
        });

        suite('runtime: deleting the only tablet', getHarness => {
            it('writes info.connection false once no tablet is enabled', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await configure(harness, {});
                // Nothing listens on this port: the tablet stays offline.
                await createDevice(harness, 'away', 'Away', restNative(await freePort()));
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);
                await waitFor(() => harness.hasLog('Away (127.0.0.1) not reachable'), true, 15_000);
                await loadDevices(harness);
                const before = await getState(harness, 'freekiosk.0.info.connection');

                const reply = await dm(harness, 'dm:deviceAction', { deviceId: 'away', actionId: 'delete' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                const after = await getState(harness, 'freekiosk.0.info.connection');
                expect(after.val).to.equal(false);
                expect(after.ts).to.be.above(before.ts);
                expect(await objectIds(harness, 'freekiosk.0.away')).to.deep.equal([]);
            });
        });

        suite('runtime: busy broker port', getHarness => {
            it('shows the broker problem and starts the broker with the next MQTT tablet', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const busy = net.createServer();
                await new Promise(resolve => busy.listen(0, resolve));
                const mqttPort = busy.address().port;
                await configure(harness, { mqttPort, mqttUser: 'iob', mqttPassword: 'secret' });
                await createDevice(harness, 'kitchen', 'Kitchen', mqttNative('kitchen'));
                await harness.enableSendTo();
                try {
                    await harness.startAdapterAndWait();
                    await deviceManagerReady(harness);
                    await waitFor(() => harness.hasLog('MQTT broker could not start'), true, 15_000);
                    const [card] = await loadDevices(harness);
                    expect(card.status.warning.en).to.match(/^MQTT broker not running: /);
                } finally {
                    await new Promise(resolve => busy.close(resolve));
                }

                let reply = await dm(harness, 'dm:instanceAction', { actionId: 'add' });
                // Fields of the inactive transport with the wrong type are not stored as sent.
                const lobbyForm = {
                    name: 'Lobby',
                    id: 'lobby',
                    transport: 'mqtt',
                    host: 5,
                    port: { a: 1 },
                    topicId: '',
                };
                reply = await answer(harness, reply, lobbyForm);
                expect(reply.result).to.deep.equal({ refresh: true });
                expect((await getObject(harness, 'freekiosk.0.lobby'))?.native).to.deep.equal(mqttNative('lobby'));
                await waitFor(() => harness.hasLog(`MQTT broker listening on port ${mqttPort}`), true, 10_000);

                const tablet = await mqtt.connectAsync(`mqtt://127.0.0.1:${mqttPort}`, {
                    username: 'iob',
                    password: 'secret',
                    reconnectPeriod: 0,
                });
                try {
                    // The tablet registered while the port was busy is known to the broker as well.
                    await tablet.publishAsync('freekiosk/kitchen/availability', 'online', { qos: 1 });
                    await waitFor(
                        async () => (await getState(harness, 'freekiosk.0.kitchen.info.unreachable'))?.val,
                        false,
                        10_000,
                    );
                } finally {
                    tablet.end(true);
                }
                const cards = Object.fromEntries((await loadDevices(harness)).map(c => [c.id, c]));
                expect(cards.kitchen.status).not.to.have.property('warning');
                expect(cards.lobby.status).not.to.have.property('warning');
            });
        });

        suite('status after stop', getHarness => {
            it('drops a status that arrives while the tablet is deleted', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                const mqttPort = await freePort();
                await configure(harness, { mqttPort, mqttUser: 'iob', mqttPassword: 'secret' });
                await createDevice(harness, 'kitchen', 'Kitchen', mqttNative('kitchen'));
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);
                await waitFor(() => harness.hasLog(`MQTT broker listening on port ${mqttPort}`), true, 15_000);

                const tablet = await mqtt.connectAsync(`mqtt://127.0.0.1:${mqttPort}`, {
                    username: 'iob',
                    password: 'secret',
                    reconnectPeriod: 0,
                });
                const closed = new Promise(resolve => tablet.once('close', resolve));
                try {
                    await tablet.publishAsync('freekiosk/kitchen/state', JSON.stringify(mqttState), { qos: 1 });
                    await waitFor(
                        async () => (await getState(harness, 'freekiosk.0.kitchen.battery.level'))?.val,
                        mqttState.battery.level,
                        10_000,
                    );
                    await loadDevices(harness);
                    // An end-state check only: nothing orders the late publish against stopTablet from
                    // outside, and once removeTopic ran the broker drops it before applyStatus. The stopped
                    // mark is covered by the REST tests (in-flight status and image after stop).
                    const deleted = dm(harness, 'dm:deviceAction', { deviceId: 'kitchen', actionId: 'delete' });
                    const later = { ...mqttState, battery: { ...mqttState.battery, level: 42 } };
                    tablet.publish('freekiosk/kitchen/state', JSON.stringify(later));
                    expect((await deleted).result).to.deep.equal({ refresh: 'devices' });
                    await closed;
                } finally {
                    tablet.end(true);
                }
                await delay(2000);
                expect(await objectIds(harness, 'freekiosk.0.kitchen')).to.deep.equal([]);
                const states = await call(harness.states.getKeys.bind(harness.states), 'freekiosk.0.kitchen.*');
                expect(states).to.deep.equal([]);
            });
        });

        suite('image after stop', getHarness => {
            let rest;
            before(async () => (rest = await restServer({ holdScreenshots: true })));
            after(() => rest.close());

            it('stores no screenshot of a tablet disabled or deleted during the download', async function () {
                this.timeout(90_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val ?? null;
                const set = (id, val) => call(harness.states.setState.bind(harness.states), id, { val, ack: false });
                const screenshots = () => rest.requests.filter(r => r === 'GET /api/screenshot').length;
                await configure(harness, {});
                await createDevice(harness, 'cam1', 'Cam 1', restNative(rest.port));
                await createDevice(harness, 'cam2', 'Cam 2', restNative(rest.port));
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);
                await waitFor(() => get('freekiosk.0.cam1.info.unreachable'), false, 15_000);
                await waitFor(() => get('freekiosk.0.cam2.info.unreachable'), false, 15_000);
                await loadDevices(harness);

                // Disabled while the screenshot download is open; the answer comes after the action returned.
                await set('freekiosk.0.cam1.commands.screenshot', true);
                await waitFor(async () => screenshots(), 1, 10_000);
                let reply = await dm(harness, 'dm:deviceAction', { deviceId: 'cam1', actionId: 'enable/disable' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                rest.release();

                // Deleted while the screenshot download is open.
                await set('freekiosk.0.cam2.commands.screenshot', true);
                await waitFor(async () => screenshots(), 2, 10_000);
                reply = await dm(harness, 'dm:deviceAction', { deviceId: 'cam2', actionId: 'delete' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                rest.release();

                await delay(2000);
                expect(rest.aborted.filter(r => r === 'GET /api/screenshot')).to.have.length(2);
                expect(await get('freekiosk.0.cam1.images.screenshot')).to.equal(null);
                expect(await get('freekiosk.0.cam1.images.screenshotTime')).to.equal(null);
                expect(await get('freekiosk.0.cam1.commands.screenshot')).to.equal(true);
                expect((await getState(harness, 'freekiosk.0.cam1.commands.screenshot'))?.ack).to.equal(false);
                expect(await harness.objects.fileExists('freekiosk.0', 'cam1/screenshot.png')).to.equal(false);
                expect(await objectIds(harness, 'freekiosk.0.cam2')).to.deep.equal([]);
                const states = await call(harness.states.getKeys.bind(harness.states), 'freekiosk.0.cam2.*');
                expect(states).to.deep.equal([]);
                expect(await harness.objects.fileExists('freekiosk.0', 'cam2/screenshot.png')).to.equal(false);
            });
        });

        suite('runtime: a command while its tablet stops', getHarness => {
            let rest;
            before(async () => (rest = await restServer({ holdCommands: true })));
            after(() => rest.close());

            it('answers that the tablet no longer runs and acknowledges nothing', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val;
                await configure(harness, {});
                await createDevice(harness, 'hall', 'Hall', restNative(rest.port));
                await harness.enableSendTo();
                await harness.startAdapterAndWait();
                await deviceManagerReady(harness);
                await waitFor(() => get('freekiosk.0.hall.screen.on'), restStatus.data.screen.on, 15_000);
                await loadDevices(harness);

                // The request stays open until the tablet is disabled, which aborts it.
                const control = dm(harness, 'dm:deviceControl', {
                    deviceId: 'hall',
                    controlId: 'screen',
                    state: false,
                });
                await waitFor(async () => rest.requests.includes('POST /api/screen/off'), true, 10_000);
                const reply = await dm(harness, 'dm:deviceAction', { deviceId: 'hall', actionId: 'enable/disable' });
                expect(reply.result).to.deep.equal({ refresh: 'devices' });
                expect((await control).result.error.message).to.equal('Tablet is not running');
                await waitFor(async () => rest.aborted.includes('POST /api/screen/off'), true, 5_000);
                expect(await get('freekiosk.0.hall.screen.on')).to.equal(restStatus.data.screen.on);
                expect(harness.hasLog('screen.on failed')).to.equal(false);
            });
        });

        suite('runtime: a delete that js-controller skips', getHarness => {
            let rest;
            before(async () => (rest = await restServer()));
            after(() => rest.close());

            it('keeps the tablet running and says why', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                const get = async id => (await getState(harness, id))?.val;
                await configure(harness, {});
                // js-controller deletes the children and skips the protected device object without an error.
                await call(harness.objects.setObject.bind(harness.objects), 'freekiosk.0.hall', {
                    type: 'device',
                    common: { name: 'Hall', dontDelete: true },
                    native: restNative(rest.port),
                });
                try {
                    await harness.enableSendTo();
                    await harness.startAdapterAndWait();
                    await deviceManagerReady(harness);
                    await waitFor(() => get('freekiosk.0.info.connection'), true, 15_000);
                    await loadDevices(harness);

                    let reply = await dm(harness, 'dm:deviceAction', { deviceId: 'hall', actionId: 'delete' });
                    expect(reply.type).to.equal('message');
                    expect(reply.message.en).to.equal(
                        'Not deleted: the device object is protected by common.dontDelete. The tablet stays as it was.',
                    );
                    reply = await answer(harness, reply, undefined);
                    expect(reply.result).to.deep.equal({ refresh: 'none' });

                    // Running again with its objects created anew, and still counted by info.connection.
                    await waitFor(() => get('freekiosk.0.hall.info.unreachable'), false, 15_000);
                    await waitFor(() => get('freekiosk.0.info.connection'), true, 5_000);
                    const [card] = await loadDevices(harness);
                    expect(card.id).to.equal('hall');
                    expect(card.status).not.to.have.property('warning');
                } finally {
                    // The protected object survives the reset between test runs and would show up as an extra
                    // tablet in the other suites; unprotect and delete it.
                    await call(harness.objects.setObject.bind(harness.objects), 'freekiosk.0.hall', {
                        type: 'device',
                        common: { name: 'Hall' },
                        native: {},
                    });
                    await call(harness.objects.delObject.bind(harness.objects), 'freekiosk.0.hall');
                }
            });
        });
    },
});
