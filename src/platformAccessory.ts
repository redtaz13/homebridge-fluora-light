import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { FluoraClient, type FluoraResponse } from './fluoraClient.js';
import type { FluoraDevice, FluoraHomebridgePlatform } from './platform.js';

const SNAPSHOT_CACHE_MS = 1000;
const REFRESH_INTERVAL_MS = 5000;
const ON_OFF_VALUE_ID = 'phnzVG';
const BRIGHTNESS_VALUE_ID = 'vChKsv';
const SATURATION_VALUE_ID = 'opm8As';
const HUE_VALUE_ID = 'HMKtSa';
const MODE_VALUE_ID = 'Cxu5QC';
const MANUAL_MODE_VALUE = 2;

interface LightState {
  On: boolean;
  Brightness: number;
  Hue: number;
  Saturation: number;
}

interface OnSnapshot {
  on: boolean;
}

interface ColorSnapshot {
  brightness: number;
  hue: number;
  saturation: number;
}

export class FluoraPlatformAccessory {
  private readonly service: Service;
  private readonly state: LightState;
  private device: FluoraDevice;
  private client: FluoraClient;
  private cachedOnSnapshot?: OnSnapshot;
  private cachedOnSnapshotAt = 0;
  private pendingOnSnapshot?: Promise<OnSnapshot>;
  private cachedColorSnapshot?: ColorSnapshot;
  private cachedColorSnapshotAt = 0;
  private pendingColorSnapshot?: Promise<ColorSnapshot>;
  private readonly refreshTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly platform: FluoraHomebridgePlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.device = this.accessory.context.device as FluoraDevice;
    this.client = new FluoraClient({ host: this.device.ipAddress });

    this.state = {
      On: false,
      Brightness: 100,
      Hue: 0,
      Saturation: 0,
      ...this.accessory.context.state,
    };
    this.accessory.context.state = this.state;

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Fluora')
      .setCharacteristic(this.platform.Characteristic.Model, this.device.model ?? 'Fluora Smart Light')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, this.device.serial)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, this.device.firmwareVersion);

    this.service = this.accessory.getService(this.platform.Service.Lightbulb)
      || this.accessory.addService(this.platform.Service.Lightbulb);

    this.service.setCharacteristic(this.platform.Characteristic.Name, this.device.nickname);

    this.service.getCharacteristic(this.platform.Characteristic.On)
      .onSet(this.setOn.bind(this))
      .onGet(this.getOn.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.Brightness)
      .onSet(this.setBrightness.bind(this))
      .onGet(this.getBrightness.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.Hue)
      .onSet(this.setHue.bind(this))
      .onGet(this.getHue.bind(this));

    this.service.getCharacteristic(this.platform.Characteristic.Saturation)
      .onSet(this.setSaturation.bind(this))
      .onGet(this.getSaturation.bind(this));

    this.refreshTimer = setInterval(() => {
      void this.refreshCharacteristics();
    }, REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();

    this.platform.api.on('shutdown', () => {
      clearInterval(this.refreshTimer);
    });

    void this.refreshCharacteristics();
  }

  updateDevice(device: FluoraDevice) {
    const ipAddressChanged = device.ipAddress !== this.device.ipAddress;

    this.device = device;
    this.accessory.context.device = device;

    if (ipAddressChanged) {
      this.client = new FluoraClient({ host: device.ipAddress });
      this.cachedOnSnapshot = undefined;
      this.cachedOnSnapshotAt = 0;
      this.pendingOnSnapshot = undefined;
      this.cachedColorSnapshot = undefined;
      this.cachedColorSnapshotAt = 0;
      this.pendingColorSnapshot = undefined;
    }

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Model, device.model ?? 'Fluora Smart Light')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, device.serial)
      .setCharacteristic(this.platform.Characteristic.FirmwareRevision, device.firmwareVersion);

    this.service.setCharacteristic(this.platform.Characteristic.Name, device.nickname);
  }

  async setOn(value: CharacteristicValue) {
    const isOn = value as boolean;

    try {
      if (isOn) {
        await this.setParameter(ON_OFF_VALUE_ID, true);
        await this.setParameter(MODE_VALUE_ID, MANUAL_MODE_VALUE);
      } else {
        await this.setParameter(ON_OFF_VALUE_ID, false);
      }

      this.state.On = isOn;
      this.updateCachedOnSnapshot({ on: isOn });
      this.service.updateCharacteristic(this.platform.Characteristic.On, isOn);
      this.platform.log.debug('Set Fluora On -> %s', isOn);
    } catch (error) {
      this.throwCommunicationFailure('On', error);
    }
  }

  async getOn(): Promise<CharacteristicValue> {
    try {
      const snapshot = await this.getOnSnapshot();
      this.platform.log.debug('Get Fluora On -> %s', snapshot.on);
      return snapshot.on;
    } catch (error) {
      this.throwCommunicationFailure('On', error);
    }
  }

  async setBrightness(value: CharacteristicValue) {
    const brightness = this.clamp(value as number, 0, 100);

    try {
      await this.setParameter(BRIGHTNESS_VALUE_ID, brightness / 100);
      await this.setParameter(MODE_VALUE_ID, MANUAL_MODE_VALUE);

      this.state.Brightness = brightness;
      this.updateCachedColorSnapshot({ brightness });
      this.service.updateCharacteristic(this.platform.Characteristic.Brightness, brightness);
      this.platform.log.debug('Set Fluora Brightness -> %d', brightness);
    } catch (error) {
      this.throwCommunicationFailure('Brightness', error);
    }
  }

  async getBrightness(): Promise<CharacteristicValue> {
    try {
      const snapshot = await this.getColorSnapshot();
      this.platform.log.debug('Get Fluora Brightness -> %d', snapshot.brightness);
      return snapshot.brightness;
    } catch (error) {
      this.throwCommunicationFailure('Brightness', error);
    }
  }

  async setHue(value: CharacteristicValue) {
    const hue = this.clamp(value as number, 0, 360);

    try {
      await this.setParameter(HUE_VALUE_ID, hue / 360);
      await this.setParameter(MODE_VALUE_ID, MANUAL_MODE_VALUE);

      this.state.Hue = hue;
      this.updateCachedColorSnapshot({ hue });
      this.service.updateCharacteristic(this.platform.Characteristic.Hue, hue);
      this.platform.log.debug('Set Fluora Hue -> %d', hue);
    } catch (error) {
      this.throwCommunicationFailure('Hue', error);
    }
  }

  async getHue(): Promise<CharacteristicValue> {
    try {
      const snapshot = await this.getColorSnapshot();
      this.platform.log.debug('Get Fluora Hue -> %d', snapshot.hue);
      return snapshot.hue;
    } catch (error) {
      this.throwCommunicationFailure('Hue', error);
    }
  }

  async setSaturation(value: CharacteristicValue) {
    const saturation = this.clamp(value as number, 0, 100);

    try {
      await this.setParameter(SATURATION_VALUE_ID, saturation / 100);
      await this.setParameter(MODE_VALUE_ID, MANUAL_MODE_VALUE);

      this.state.Saturation = saturation;
      this.updateCachedColorSnapshot({ saturation });
      this.service.updateCharacteristic(this.platform.Characteristic.Saturation, saturation);
      this.platform.log.debug('Set Fluora Saturation -> %d', saturation);
    } catch (error) {
      this.throwCommunicationFailure('Saturation', error);
    }
  }

  async getSaturation(): Promise<CharacteristicValue> {
    try {
      const snapshot = await this.getColorSnapshot();
      this.platform.log.debug('Get Fluora Saturation -> %d', snapshot.saturation);
      return snapshot.saturation;
    } catch (error) {
      this.throwCommunicationFailure('Saturation', error);
    }
  }

  private getOnSnapshot(): Promise<OnSnapshot> {
    const now = Date.now();

    if (this.cachedOnSnapshot && now - this.cachedOnSnapshotAt < SNAPSHOT_CACHE_MS) {
      return Promise.resolve(this.cachedOnSnapshot);
    }

    if (this.pendingOnSnapshot) {
      return this.pendingOnSnapshot;
    }

    this.pendingOnSnapshot = this.readOnSnapshot()
      .then((snapshot) => {
        this.cachedOnSnapshot = snapshot;
        this.cachedOnSnapshotAt = Date.now();
        return snapshot;
      })
      .finally(() => {
        this.pendingOnSnapshot = undefined;
      });

    return this.pendingOnSnapshot;
  }

  private getColorSnapshot(): Promise<ColorSnapshot> {
    const now = Date.now();

    if (this.cachedColorSnapshot && now - this.cachedColorSnapshotAt < SNAPSHOT_CACHE_MS) {
      return Promise.resolve(this.cachedColorSnapshot);
    }

    if (this.pendingColorSnapshot) {
      return this.pendingColorSnapshot;
    }

    this.pendingColorSnapshot = this.readColorSnapshot()
      .then((snapshot) => {
        this.cachedColorSnapshot = snapshot;
        this.cachedColorSnapshotAt = Date.now();
        return snapshot;
      })
      .finally(() => {
        this.pendingColorSnapshot = undefined;
      });

    return this.pendingColorSnapshot;
  }

  private async readOnSnapshot(): Promise<OnSnapshot> {
    const response = await this.client.get('domain', { domain: 'engine' });
    return this.parseOnSnapshot(response);
  }

  private async readColorSnapshot(): Promise<ColorSnapshot> {
    const response = await this.client.get('domain', { domain: 'mode/manual' });
    return this.parseColorSnapshot(response);
  }

  private async setParameter(id: string, value: unknown): Promise<void> {
    await this.client.post('parameter', {
      payload: {
        id,
        value,
      },
    });
  }

  private updateCachedOnSnapshot(update: Partial<OnSnapshot>) {
    if (!this.cachedOnSnapshot) {
      return;
    }

    this.cachedOnSnapshot = {
      ...this.cachedOnSnapshot,
      ...update,
    };
    this.cachedOnSnapshotAt = Date.now();
  }

  private updateCachedColorSnapshot(update: Partial<ColorSnapshot>) {
    if (!this.cachedColorSnapshot) {
      return;
    }

    this.cachedColorSnapshot = {
      ...this.cachedColorSnapshot,
      ...update,
    };
    this.cachedColorSnapshotAt = Date.now();
  }

  private async refreshCharacteristics() {
    try {
      const [onSnapshot, colorSnapshot] = await Promise.all([
        this.readOnSnapshot(),
        this.readColorSnapshot(),
      ]);

      this.cachedOnSnapshot = onSnapshot;
      this.cachedOnSnapshotAt = Date.now();
      this.cachedColorSnapshot = colorSnapshot;
      this.cachedColorSnapshotAt = Date.now();
      this.state.On = onSnapshot.on;
      this.state.Brightness = colorSnapshot.brightness;
      this.state.Hue = colorSnapshot.hue;
      this.state.Saturation = colorSnapshot.saturation;

      this.service.updateCharacteristic(this.platform.Characteristic.On, onSnapshot.on);
      this.service.updateCharacteristic(this.platform.Characteristic.Brightness, colorSnapshot.brightness);
      this.service.updateCharacteristic(this.platform.Characteristic.Hue, colorSnapshot.hue);
      this.service.updateCharacteristic(this.platform.Characteristic.Saturation, colorSnapshot.saturation);

      this.platform.log.debug(
        'Refreshed Fluora state for %s -> On: %s, Brightness: %d, Hue: %d, Saturation: %d',
        this.device.nickname,
        onSnapshot.on,
        colorSnapshot.brightness,
        colorSnapshot.hue,
        colorSnapshot.saturation,
      );
    } catch (error) {
      this.platform.log.debug('Failed to refresh Fluora state for %s: %s', this.device.nickname, String(error));
    }
  }

  private parseOnSnapshot(response: FluoraResponse): OnSnapshot {
    const payload = this.getRecord(response, 'payload');

    return {
      on: this.getTypedPayloadValue(payload, 'is_displaying', 'boolean'),
    };
  }

  private parseColorSnapshot(response: FluoraResponse): ColorSnapshot {
    const payload = this.getRecord(response, 'payload');
    const palette = this.getRecord(payload, 'palette');
    const brightness = this.getTypedPayloadValue(palette, 'master_brightness', 'number');
    const hue = this.getTypedPayloadValue(palette, 'hue', 'number');
    const saturation = this.getTypedPayloadValue(palette, 'saturation', 'number');

    if (!Number.isFinite(brightness)) {
      throw new Error('payload.palette.master_brightness.v was not finite');
    }

    if (!Number.isFinite(hue)) {
      throw new Error('payload.palette.hue.v was not finite');
    }

    if (!Number.isFinite(saturation)) {
      throw new Error('payload.palette.saturation.v was not finite');
    }

    return {
      brightness: this.clamp(brightness * 100, 0, 100),
      hue: this.clamp(hue * 360, 0, 360),
      saturation: this.clamp(saturation * 100, 0, 100),
    };
  }

  private getTypedPayloadValue<T extends 'boolean' | 'number'>(
    payload: Record<string, unknown>,
    key: string,
    expectedType: T,
  ): T extends 'boolean' ? boolean : number {
    const entry = this.getRecord(payload, key);
    const value = entry.v;

    if (typeof value !== expectedType) {
      throw new Error(`payload.${key}.v was not a ${expectedType}`);
    }

    return value as T extends 'boolean' ? boolean : number;
  }

  private getRecord(record: Record<string, unknown>, key: string): Record<string, unknown> {
    const value = record[key];

    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${key} was not an object`);
    }

    return value as Record<string, unknown>;
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
  }

  private throwCommunicationFailure(characteristic: string, error: unknown): never {
    this.platform.log.debug('Failed to read Fluora %s: %s', characteristic, String(error));
    throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
}
