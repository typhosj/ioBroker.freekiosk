import { expect } from 'chai';
import type { EventEmitter } from 'node:events';
import { connect, type Socket } from 'node:net';
import { connectAsync, type IClientOptions, type MqttClient } from 'mqtt';
import {
    Broker,
    CONNECT_TIMEOUT_MS,
    parseTopic,
    PRELOGIN_PER_ADDRESS,
    STATE_MAX_BYTES,
    type BrokerEvents,
} from './broker';

type Call = [string, ...unknown[]];

function recorder(): { calls: Call[]; events: BrokerEvents } {
    const calls: Call[] = [];
    const events: BrokerEvents = {
        status: (...a) => calls.push(['status', ...a]),
        online: (...a) => calls.push(['online', ...a]),
        image: (...a) => calls.push(['image', ...a]),
        unknownTablet: (...a) => calls.push(['unknownTablet', ...a]),
        dropped: (...a) => calls.push(['dropped', ...a]),
        loginRefused: (...a) => calls.push(['loginRefused', ...a]),
        error: (...a) => calls.push(['error', ...a]),
    };
    return { calls, events };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) {
            throw new Error('condition not reached');
        }
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

function aedesOf(broker: Broker): EventEmitter {
    return (broker as unknown as { aedes: EventEmitter }).aedes;
}

async function rejection(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (err) {
        return String(err);
    }
    throw new Error('expected a rejection');
}

function willPacket(topic: string, payload: string): Record<string, unknown> {
    return { cmd: 'publish', topic, payload: Buffer.from(payload), qos: 1, retain: false, dup: false };
}

describe('parseTopic', () => {
    it('splits base, topic id and suffix', () => {
        expect(parseTopic('freekiosk', 'freekiosk/lobby/state')).to.deep.equal({
            topicId: 'lobby',
            level: 'lobby',
            suffix: 'state',
        });
        expect(parseTopic('a/b', 'a/b/Wall Display/image/screenshot')).to.deep.equal({
            topicId: 'wall_display',
            level: 'Wall Display',
            suffix: 'image/screenshot',
        });
        for (const topic of [
            'freekiosk/lobby',
            'freekiosk//state',
            'freekiosk/lobby/',
            'other/lobby/state',
            'freekiosklobby/state',
            'freekiosk/+/set/#',
            'freekiosk/#/state',
            'freekiosk/a+b/state',
        ]) {
            expect(parseTopic('freekiosk', topic), topic).to.equal(undefined);
        }
    });
});

describe('Broker', () => {
    let broker: Broker;
    let rec: ReturnType<typeof recorder>;
    const clients: MqttClient[] = [];

    async function tablet(options: IClientOptions = {}): Promise<MqttClient> {
        const client = await connectAsync(`mqtt://127.0.0.1:${broker.port}`, {
            username: 'iob',
            password: 'secret',
            reconnectPeriod: 0,
            protocolVersion: 4,
            ...options,
        });
        clients.push(client);
        return client;
    }

    beforeEach(async () => {
        rec = recorder();
        broker = await Broker.start(
            { port: 0, baseTopic: 'freekiosk', user: 'iob', password: 'secret', topicIds: ['kitchen', 'hall'] },
            rec.events,
        );
    });
    afterEach(async () => {
        for (const client of clients.splice(0)) {
            client.end(true);
        }
        await broker.close();
    });

    it('refuses a wrong login and anonymous clients', async () => {
        for (const options of [{ password: 'wrong' }, { username: undefined, password: undefined }]) {
            let refused = false;
            try {
                await tablet(options);
            } catch {
                refused = true;
            }
            expect(refused, JSON.stringify(options)).to.equal(true);
        }
        // Reported once per address, without user or password.
        expect(rec.calls.filter(c => c[0] === 'loginRefused')).to.have.length(1);
        expect(String(rec.calls.find(c => c[0] === 'loginRefused')?.[1])).to.match(/127\.0\.0\.1$/);
        expect(JSON.stringify(rec.calls)).not.to.contain('wrong');
        expect(JSON.stringify(rec.calls)).not.to.contain('iob');
    });

    it('reports availability and parsed state, and offline on disconnect', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/kitchen/availability', 'online', { retain: true, qos: 1 });
        await client.publishAsync('freekiosk/kitchen/state', JSON.stringify({ battery: { level: 7 } }));
        await until(() => rec.calls.some(c => c[0] === 'status'));
        expect(rec.calls).to.deep.include(['online', 'kitchen', true]);
        expect(rec.calls).to.deep.include(['status', 'kitchen', { battery: { level: 7 } }]);
        expect(broker.isOnline('kitchen')).to.equal(true);
        client.end(true);
        await until(() => !broker.isOnline('kitchen'));
        expect(rec.calls.at(-1)).to.deep.equal(['online', 'kitchen', false]);
    });

    it('goes offline on the last will', async () => {
        const client = await tablet({
            will: { topic: 'freekiosk/kitchen/availability', payload: Buffer.from('offline'), qos: 1, retain: true },
        });
        await client.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        client.stream.destroy();
        await until(() => !broker.isOnline('kitchen'));
    });

    it('hands images over and drops oversize payloads once', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/kitchen/image/camera_front', Buffer.from([1, 2]));
        await until(() => rec.calls.some(c => c[0] === 'image'));
        expect(rec.calls).to.deep.include(['image', 'kitchen', 'cameraFront', Buffer.from([1, 2])]);
        const big = 'x'.repeat(STATE_MAX_BYTES + 1);
        await client.publishAsync('freekiosk/kitchen/state', big);
        await client.publishAsync('freekiosk/kitchen/state', big);
        await client.publishAsync('freekiosk/kitchen/state', '{broken');
        await until(() => rec.calls.filter(c => c[0] === 'dropped').length === 2);
        expect(rec.calls.filter(c => c[0] === 'status')).to.have.length(0);
    });

    it('ignores the empty payload FreeKiosk sends to clear a disabled image stream', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/kitchen/image/screenshot', Buffer.alloc(0), { retain: true });
        await client.publishAsync('freekiosk/kitchen/image/camera_back', Buffer.from([9]));
        await until(() => rec.calls.some(c => c[0] === 'image'));
        expect(rec.calls.filter(c => c[0] === 'image')).to.deep.equal([
            ['image', 'kitchen', 'cameraBack', Buffer.from([9])],
        ]);
    });

    it('ignores unknown tablets and foreign topics without disconnecting', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/garage/state', '{}');
        await client.publishAsync('freekiosk/garage/state', '{}');
        await client.publishAsync('homeassistant/sensor/freekiosk_1/battery/config', '{}', { retain: true });
        await until(() => rec.calls.some(c => c[0] === 'unknownTablet'));
        expect(rec.calls.filter(c => c[0] === 'unknownTablet')).to.deep.equal([['unknownTablet', 'garage']]);
        expect(client.connected).to.equal(true);
    });

    it('closes a client that publishes to a $SYS/ topic, as the aedes default does', async () => {
        const client = await tablet();
        const closed = new Promise<void>(resolve => client.once('close', resolve));
        client.publish('$SYS/broker/clients/connected', '1');
        await closed;
    });

    it('binds a client to one topic id', async () => {
        const kitchen = await tablet({ clientId: 'freekiosk_a' });
        await kitchen.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        const closed = new Promise<void>(resolve => kitchen.once('close', resolve));
        kitchen.publish('freekiosk/hall/state', '{}');
        await closed;
        expect(rec.calls.filter(c => c[0] === 'status')).to.have.length(0);
    });

    it('refuses a second client on a bound topic id but lets the same client id take over', async () => {
        const first = await tablet({ clientId: 'freekiosk_a' });
        await first.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        const intruder = await tablet({ clientId: 'freekiosk_b' });
        const closed = new Promise<void>(resolve => intruder.once('close', resolve));
        intruder.publish('freekiosk/kitchen/availability', 'online');
        await closed;
        expect(broker.isOnline('kitchen')).to.equal(true);
        const again = await tablet({ clientId: 'freekiosk_a' });
        await again.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen') && again.connected);
        // A will of the replaced session that arrives this late must not overwrite availability.
        // Over the wire aedes publishes it before the new session can announce itself, so the
        // late delivery is injected on the broker's aedes instance.
        aedesOf(broker).emit('publish', willPacket('freekiosk/kitchen/availability', 'offline'), { id: 'freekiosk_a' });
        expect(broker.isOnline('kitchen')).to.equal(true);
    });

    it('reports aedes errors instead of crashing', () => {
        aedesOf(broker).emit('error', new Error('boom'));
        expect(rec.calls.filter(c => c[0] === 'error').map(c => String(c[1]))).to.deep.equal(['Error: boom']);
    });

    it('delivers commands only to the own set topic', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/kitchen/availability', 'online');
        // mqtt.js rejects a SUBACK with a refused topic (QoS 128) and attaches the packet to the error.
        const granted = await client
            .subscribeAsync(['freekiosk/kitchen/set/#', 'freekiosk/hall/set/#', '#'])
            .catch((err: unknown) => {
                const packet = (err as { packet?: { granted?: number[] } }).packet;
                if (!packet?.granted) {
                    throw err;
                }
                return packet.granted.map(qos => ({ qos }));
            });
        expect(granted[0].qos).not.to.equal(128);
        expect(granted.slice(1).map(g => g.qos)).to.deep.equal([128, 128]);
        const received = new Promise<[string, string]>(resolve =>
            client.once('message', (topic, payload) => resolve([topic, payload.toString()])),
        );
        await until(() => broker.isOnline('kitchen'));
        await broker.publish('kitchen', 'screen', 'OFF');
        expect(await received).to.deep.equal(['freekiosk/kitchen/set/screen', 'OFF']);
    });

    it('matches a topic id in any spelling and sends commands in the spelling the tablet uses', async () => {
        // FreeKiosk uses its device name unchanged as topic id, e.g. the model name KFTRPWI.
        const client = await tablet();
        await client.subscribeAsync('freekiosk/KITCHEN/set/#');
        await client.publishAsync('freekiosk/KITCHEN/availability', 'online');
        await client.publishAsync('freekiosk/KITCHEN/state', '{}');
        await until(() => broker.isOnline('kitchen') && rec.calls.some(c => c[0] === 'status'));
        expect(rec.calls).to.deep.include(['status', 'kitchen', {}]);
        expect(rec.calls.filter(c => c[0] === 'unknownTablet')).to.have.length(0);
        const received = new Promise<[string, string]>(resolve =>
            client.once('message', (topic, payload) => resolve([topic, payload.toString()])),
        );
        await broker.publish('kitchen', 'screen', 'OFF');
        expect(await received).to.deep.equal(['freekiosk/KITCHEN/set/screen', 'OFF']);
    });

    it('treats two spellings of one topic id as the same tablet', async () => {
        const first = await tablet({ clientId: 'freekiosk_a' });
        await first.publishAsync('freekiosk/Kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        const second = await tablet({ clientId: 'freekiosk_b' });
        const closed = new Promise<void>(resolve => second.once('close', resolve));
        second.publish('freekiosk/kitchen/availability', 'online');
        await closed;
        expect(broker.isOnline('kitchen')).to.equal(true);
    });

    it('refuses commands while the tablet does not subscribe to them', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        // FreeKiosk subscribes to set/# only with "Allow remote control" on.
        expect(await rejection(broker.publish('kitchen', 'screen', 'OFF'))).to.contain('Allow remote control');
        await client.subscribeAsync('freekiosk/kitchen/set/#');
        await broker.publish('kitchen', 'screen', 'OFF');
        await client.unsubscribeAsync('freekiosk/kitchen/set/#');
        expect(await rejection(broker.publish('kitchen', 'screen', 'OFF'))).to.contain('Allow remote control');
    });

    it('ignores oversize payloads on unknown suffixes', async () => {
        const client = await tablet();
        await client.publishAsync('freekiosk/kitchen/whatever', 'x'.repeat(70 * 1024));
        await client.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        expect(rec.calls.filter(c => c[0] === 'dropped')).to.have.length(0);
    });

    it('reports at most 100 distinct unknown tablets', async () => {
        const client = await tablet();
        for (let i = 0; i < 105; i++) {
            await client.publishAsync(`freekiosk/ghost${i}/state`, '{}');
        }
        await client.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        expect(rec.calls.filter(c => c[0] === 'unknownTablet')).to.have.length(100);
    });

    it('is not online after a reconnect until it announces itself again', async () => {
        const first = await tablet({ clientId: 'freekiosk_a' });
        await first.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        first.end(true);
        await until(() => !broker.isOnline('kitchen'));
        const again = await tablet({ clientId: 'freekiosk_a' });
        await again.subscribeAsync('freekiosk/kitchen/set/#');
        expect(broker.isOnline('kitchen')).to.equal(false);
        await again.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
    });

    it('closes a connection that sends more than the pre-login budget', async () => {
        const socket = connect(broker.port, '127.0.0.1');
        socket.on('error', () => undefined); // the broker may reset while we still write
        let closed = false;
        socket.on('close', () => (closed = true));
        await new Promise<void>(resolve => socket.once('connect', resolve));
        // CONNECT fixed header declaring 100,000,000 bytes remaining length, then 128 KB of it.
        socket.write(Buffer.from([0x10, 0x80, 0xc2, 0xd7, 0x2f]));
        socket.write(Buffer.alloc(128 * 1024));
        try {
            await until(() => closed, 1500);
        } finally {
            socket.destroy();
        }
        await tablet();
    });

    it('closes at once while a connection has not sent CONNECT yet', async () => {
        const socket = connect(broker.port, '127.0.0.1');
        socket.on('error', () => undefined);
        await new Promise<void>(resolve => socket.once('connect', resolve));
        const started = Date.now();
        try {
            await broker.close();
        } finally {
            socket.destroy();
        }
        expect(Date.now() - started).to.be.below(1000);
        // afterEach closes the broker again
        broker = await Broker.start(
            { port: 0, baseTopic: 'freekiosk', user: 'iob', password: 'secret', topicIds: ['kitchen'] },
            rec.events,
        );
    });

    it('rejects start on a port already in use', async () => {
        let code = '';
        try {
            await Broker.start(
                { port: broker.port, baseTopic: 'freekiosk', user: 'iob', password: 'secret', topicIds: ['kitchen'] },
                recorder().events,
            );
        } catch (err) {
            code = (err as NodeJS.ErrnoException).code ?? '';
        }
        expect(code).to.equal('EADDRINUSE');
    });

    it('refuses a subscription with a wildcard in place of the topic id', async () => {
        await broker.close();
        // "_" is the normal form of "+", so the level would otherwise bind to this tablet.
        broker = await Broker.start(
            { port: 0, baseTopic: 'freekiosk', user: 'iob', password: 'secret', topicIds: ['_', 'kitchen'] },
            rec.events,
        );
        const client = await tablet();
        for (const topic of ['freekiosk/+/set/#', 'freekiosk/#']) {
            expect(await rejection(client.subscribeAsync(topic)), topic).to.contain('Subscribe error');
        }
        // The client is bound to nothing and can still take its own topic id.
        await client.publishAsync('freekiosk/kitchen/availability', 'online');
        await until(() => broker.isOnline('kitchen'));
        expect(broker.isOnline('_')).to.equal(false);
    });

    it('closes a connection that sends no CONNECT in time', () => {
        expect((aedesOf(broker) as unknown as { connectTimeout: number }).connectTimeout).to.equal(CONNECT_TIMEOUT_MS);
    });

    it('accepts at most four connections without login per address', async () => {
        const idle: Socket[] = [];
        const open = async (): Promise<{ socket: Socket; closed: () => boolean }> => {
            const socket = connect(broker.port, '127.0.0.1');
            socket.on('error', () => undefined);
            let closed = false;
            socket.on('close', () => (closed = true));
            await new Promise<void>(resolve => socket.once('connect', resolve));
            return { socket, closed: () => closed };
        };
        try {
            for (let i = 0; i < PRELOGIN_PER_ADDRESS; i++) {
                idle.push((await open()).socket);
            }
            const fifth = await open();
            idle.push(fifth.socket);
            await until(fifth.closed, 1500);

            // A closed idle connection frees its place; a successful login frees it as well.
            idle[0].destroy();
            await until(() => {
                const sockets = (broker as unknown as { waiting: Map<string, number> }).waiting;
                return [...sockets.values()].every(n => n < PRELOGIN_PER_ADDRESS);
            });
            await tablet();
            const again = await open();
            idle.push(again.socket);
            await new Promise(resolve => setTimeout(resolve, 300));
            expect(again.closed()).to.equal(false);
        } finally {
            for (const socket of idle) {
                socket.destroy();
            }
        }
    });

    it('refuses to publish to an offline tablet', async () => {
        expect(await rejection(broker.publish('hall', 'reload', 'PRESS'))).to.contain('not connected');
    });

    describe('topic ids at runtime', () => {
        const maxConnections = (): number =>
            (broker as unknown as { server: { maxConnections: number } }).server.maxConnections;

        async function restart(topicIds: string[]): Promise<void> {
            await broker.close();
            broker = await Broker.start(
                { port: 0, baseTopic: 'freekiosk', user: 'iob', password: 'secret', topicIds },
                rec.events,
            );
        }

        it('accepts a topic id added while running', async () => {
            await restart([]);
            expect(maxConnections()).to.equal(5);
            const before = await tablet();
            await before.publishAsync('freekiosk/lobby/state', '{}');
            await until(() => rec.calls.some(c => c[0] === 'unknownTablet'));
            expect(rec.calls).to.deep.include(['unknownTablet', 'lobby']);
            broker.addTopic('lobby');
            expect(maxConnections()).to.equal(6);
            const client = await tablet();
            await client.publishAsync('freekiosk/lobby/availability', 'online');
            await client.publishAsync('freekiosk/lobby/state', '{"a":1}');
            await until(() => rec.calls.some(c => c[0] === 'status'));
            expect(rec.calls).to.deep.include(['online', 'lobby', true]);
            expect(rec.calls).to.deep.include(['status', 'lobby', { a: 1 }]);
        });

        it('makes a client that announced itself under an unknown topic id reconnect once it is added', async () => {
            await restart([]);
            // FreeKiosk sends its availability once per connect, and the broker strips retain.
            const client = await tablet({ clientId: 'freekiosk_lobby', reconnectPeriod: 50 });
            const announce = (): void => void client.publish('freekiosk/lobby/availability', 'online');
            client.on('connect', announce);
            announce();
            await client.publishAsync('freekiosk/lobby/state', '{"a":1}');
            await until(() => rec.calls.some(c => c[0] === 'unknownTablet'));
            broker.addTopic('lobby');
            await until(() => broker.isOnline('lobby'));
            expect(rec.calls).to.deep.include(['online', 'lobby', true]);
        });

        it('leaves a client bound to a known topic id connected when another topic id it used is added', async () => {
            await restart(['kitchen']);
            const client = await tablet();
            await client.publishAsync('freekiosk/kitchen/availability', 'online');
            await client.publishAsync('freekiosk/garage/state', '{}');
            await until(() => broker.isOnline('kitchen') && rec.calls.some(c => c[0] === 'unknownTablet'));
            broker.addTopic('garage');
            await new Promise(resolve => setTimeout(resolve, 200));
            expect(client.connected).to.equal(true);
            expect(broker.isOnline('kitchen')).to.equal(true);
        });

        it('forgets a topic id removed while running', async () => {
            await restart(['lobby']);
            expect(maxConnections()).to.equal(6);
            const client = await tablet();
            await client.subscribeAsync('freekiosk/lobby/set/#');
            await client.publishAsync('freekiosk/lobby/availability', 'online');
            await until(() => broker.isOnline('lobby'));
            broker.removeTopic('lobby');
            await until(() => !client.connected);
            expect(maxConnections()).to.equal(5);
            expect(rec.calls.filter(c => c[0] === 'online')).to.deep.equal([['online', 'lobby', true]]);
            expect(broker.isOnline('lobby')).to.equal(false);
            expect(await rejection(broker.publish('lobby', 'screen', 'OFF'))).to.contain('not connected');
            const again = await tablet();
            const granted = await again.subscribeAsync('freekiosk/lobby/set/#').catch((err: unknown) => {
                const packet = (err as { packet?: { granted?: number[] } }).packet;
                if (!packet?.granted) {
                    throw err;
                }
                return packet.granted.map(qos => ({ qos }));
            });
            expect(granted.map(g => g.qos)).to.deep.equal([128]);
            // A fresh spelling: the unknown report is once per name and 'lobby' was never reported.
            await again.publishAsync('freekiosk/Lobby/state', '{}');
            await until(() => rec.calls.some(c => c[0] === 'unknownTablet'));
            expect(rec.calls).to.deep.include(['unknownTablet', 'Lobby']);
            expect(rec.calls.filter(c => c[0] === 'status')).to.have.length(0);
        });

        it('reports a problem again after the topic id was removed and added', async () => {
            await restart(['lobby']);
            const big = 'x'.repeat(STATE_MAX_BYTES + 1);
            const first = await tablet();
            await first.publishAsync('freekiosk/lobby/state', big);
            await until(() => rec.calls.filter(c => c[0] === 'dropped').length === 1);
            broker.removeTopic('lobby');
            broker.addTopic('lobby');
            await until(() => !first.connected);
            const second = await tablet();
            await second.publishAsync('freekiosk/lobby/state', big);
            await until(() => rec.calls.filter(c => c[0] === 'dropped').length === 2);
        });
    });
});
