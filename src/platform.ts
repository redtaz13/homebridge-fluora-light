import dgram from 'node:dgram';

import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { FluoraPlatformAccessory } from './platformAccessory.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

const FLUORA_DISCOVERY_PORT = 5684;

interface FluoraBroadcast {
  ip_address: unknown;
  serial: unknown;
  firmware_version: unknown;
  nickname: unknown;
  debug: unknown;
}

interface FluoraDebugBroadcast {
  build: unknown;
}

export interface FluoraDevice {
  ipAddress: string;
  serial: string;
  firmwareVersion: string;
  nickname: string;
  model?: string;
  lastSeen: string;
}

export class FluoraHomebridgePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  private readonly accessoryHandlers: Map<string, FluoraPlatformAccessory> = new Map();

  private discoverySocket?: dgram.Socket;
  private readonly lastRegistrationBySerial: Map<string, number> = new Map();

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.log.debug('Finished initializing platform:', this.config.name);

    this.api.on('didFinishLaunching', () => {
      this.log.debug('Executed didFinishLaunching callback');
      this.startDiscovery();
    });

    this.api.on('shutdown', () => {
      this.discoverySocket?.close();
      this.discoverySocket = undefined;
    });
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);

    if (accessory.context.device) {
      this.accessoryHandlers.set(accessory.UUID, new FluoraPlatformAccessory(this, accessory));
    }
  }

  private startDiscovery() {
    if (this.discoverySocket) {
      return;
    }

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.discoverySocket = socket;

    socket.on('error', (error) => {
      this.log.error('Fluora discovery socket error:', error.message);
      socket.close();
      if (this.discoverySocket === socket) {
        this.discoverySocket = undefined;
      }
    });

    socket.on('message', (message, remoteInfo) => {
      this.handleDiscoveryMessage(message, remoteInfo.address);
    });

    socket.bind(FLUORA_DISCOVERY_PORT, '0.0.0.0', () => {
      this.log.info('Listening for Fluora discovery broadcasts on UDP port %d', FLUORA_DISCOVERY_PORT);
    });
  }

  private handleDiscoveryMessage(message: Buffer, remoteAddress: string) {
    let payload: unknown;

    try {
      payload = JSON.parse(message.toString('utf8'));
    } catch (error) {
      this.log.debug('Ignoring non-JSON Fluora discovery message from %s: %s', remoteAddress, String(error));
      return;
    }

    const device = this.normalizeDiscoveryPayload(payload, remoteAddress);
    if (!device) {
      this.log.debug('Ignoring incomplete Fluora discovery message from %s', remoteAddress);
      return;
    }

    this.registerOrUpdateDevice(device);
  }

  private normalizeDiscoveryPayload(payload: unknown, remoteAddress: string): FluoraDevice | undefined {
    if (!payload || typeof payload !== 'object') {
      return undefined;
    }

    const broadcast = payload as FluoraBroadcast;
    if (
      typeof broadcast.ip_address === 'string' &&
      typeof broadcast.serial === 'string' &&
      typeof broadcast.firmware_version === 'string' &&
      typeof broadcast.nickname === 'string'
    ) {
      return {
        ipAddress: broadcast.ip_address,
        serial: broadcast.serial,
        firmwareVersion: broadcast.firmware_version,
        nickname: broadcast.nickname,
        lastSeen: new Date().toISOString(),
      };
    }

    // The Fluora Mini does not send the discovery fields above. Its broadcast
    // on the same port is a debug/telemetry payload whose only top-level key
    // is "debug" (verified by capturing a Mini broadcast: 803 bytes from the
    // device, containing no ip_address, serial, firmware_version or nickname).
    // Identify the Mini from the sender's address instead: the source IP is
    // the address the CoAP client needs anyway, and the debug payload's build
    // number is the only firmware identifier the Mini provides.
    if (broadcast.debug && typeof broadcast.debug === 'object' && !Array.isArray(broadcast.debug)) {
      const debug = broadcast.debug as FluoraDebugBroadcast;

      return {
        ipAddress: remoteAddress,
        serial: `fluora-mini-${remoteAddress.replaceAll('.', '-')}`,
        firmwareVersion: typeof debug.build === 'number' || typeof debug.build === 'string'
          ? String(debug.build)
          : 'unknown',
        nickname: 'Fluora Mini',
        model: 'Fluora Mini',
        lastSeen: new Date().toISOString(),
      };
    }

    return undefined;
  }

  private registerOrUpdateDevice(device: FluoraDevice) {
    const uuid = this.api.hap.uuid.generate(device.serial);
    const existingAccessory = this.accessories.get(uuid);

    if (existingAccessory) {
      // The Mini rebroadcasts its debug payload in bursts (multiple packets
      // per second at power-up). Skip redundant accessory updates when
      // nothing about the device has changed.
      const lastRegistration = this.lastRegistrationBySerial.get(device.serial) ?? 0;
      const cachedDevice = existingAccessory.context.device as FluoraDevice | undefined;
      if (
        cachedDevice?.ipAddress === device.ipAddress &&
        Date.now() - lastRegistration < 60_000
      ) {
        return;
      }
      this.lastRegistrationBySerial.set(device.serial, Date.now());

      this.log.debug('Updating cached Fluora accessory: %s (%s)', device.nickname, device.serial);
      existingAccessory.context.device = device;
      existingAccessory.displayName = device.nickname;
      this.getAccessoryHandler(existingAccessory).updateDevice(device);
      this.api.updatePlatformAccessories([existingAccessory]);
      return;
    }

    this.lastRegistrationBySerial.set(device.serial, Date.now());

    this.log.info('Adding new Fluora accessory: %s (%s)', device.nickname, device.serial);

    const accessory = new this.api.platformAccessory(device.nickname, uuid);
    accessory.context.device = device;

    this.accessoryHandlers.set(uuid, new FluoraPlatformAccessory(this, accessory));
    this.accessories.set(uuid, accessory);
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
  }

  private getAccessoryHandler(accessory: PlatformAccessory): FluoraPlatformAccessory {
    const existingHandler = this.accessoryHandlers.get(accessory.UUID);
    if (existingHandler) {
      return existingHandler;
    }

    const handler = new FluoraPlatformAccessory(this, accessory);
    this.accessoryHandlers.set(accessory.UUID, handler);
    return handler;
  }
}
