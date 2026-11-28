'use strict';

/**
 * A tiny MQTT 3.1.1 broker for test/outage.js: connect, subscribe with + and #, retained messages,
 * QoS 0 and 1 publishes, ping. `stop()` behaves like a broker that goes down (connections break,
 * the port refuses); `start(port)` brings it back with its retained messages, like a broker with
 * persistence. Built on mqtt-packet, which mqtt.js uses itself.
 */

const net = require('node:net');
const mqttPacket = require('mqtt-packet');

function matches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i += 1) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

class TestBroker {
  constructor() {
    this.retained = new Map(); // topic -> Buffer
    this.clients = new Set();
    this.server = null;
    this.port = null;
    this.connects = 0;
  }

  start(port = 0) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket));
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.port = server.address().port;
        resolve(this.port);
      });
    });
  }

  accept(socket) {
    const client = { socket, subscriptions: [] };
    const parser = mqttPacket.parser({ protocolVersion: 4 });
    client.send = (packet) => {
      if (!socket.destroyed) socket.write(mqttPacket.generate(packet));
    };
    const deliver = (target, topic, payload, retain) => target.send({
      cmd: 'publish', topic, payload, qos: 0, retain, dup: false,
    });

    parser.on('packet', (packet) => {
      switch (packet.cmd) {
        case 'connect':
          this.connects += 1;
          client.send({ cmd: 'connack', returnCode: 0, sessionPresent: false });
          break;
        case 'subscribe': {
          const filters = packet.subscriptions.map((s) => s.topic);
          client.subscriptions.push(...filters);
          client.send({ cmd: 'suback', messageId: packet.messageId, granted: packet.subscriptions.map(() => 0) });
          for (const [topic, payload] of this.retained) {
            if (filters.some((f) => matches(f, topic))) deliver(client, topic, payload, true);
          }
          break;
        }
        case 'publish':
          if (packet.retain) {
            if (packet.payload.length === 0) this.retained.delete(packet.topic);
            else this.retained.set(packet.topic, packet.payload);
          }
          if (packet.qos === 1) client.send({ cmd: 'puback', messageId: packet.messageId });
          for (const other of this.clients) {
            if (other.subscriptions.some((f) => matches(f, packet.topic))) deliver(other, packet.topic, packet.payload, false);
          }
          break;
        case 'pingreq':
          client.send({ cmd: 'pingresp' });
          break;
        case 'disconnect':
          socket.end();
          break;
        default:
          break;
      }
    });
    parser.on('error', () => socket.destroy());
    socket.on('data', (data) => parser.parse(data));
    socket.on('error', () => {});
    socket.on('close', () => this.clients.delete(client));
    this.clients.add(client);
  }

  async stop() {
    for (const client of this.clients) client.socket.destroy();
    this.clients.clear();
    if (this.server) await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }
}

module.exports = { TestBroker, matches };
