import { PeripheralData } from './ble.types';
import { Logger } from './common/logger';
import { TemperatureDevice } from './temperatureBluetoothDevice';

declare var ble: any;

/**
 * INKBIRD iBBQ "BW" series Bluetooth BBQ thermometer (IBBQ-4BW and siblings).
 *
 * These are NOT the classic iBBQ protocol. Despite the shared iBBQ branding,
 * the BW units expose the 0xFF00 service used by the INT-11xx thermometers
 * rather than the 0xFFF0 service of the older iBBQ line, and they need no
 * credential handshake — notifications stream as soon as they are enabled.
 * Routing a BW unit through InkbirdIbbqThermometer therefore fails on every
 * read and write with "Service 0000fff0-... not found" and no temperature
 * ever reaches the app (#1219).
 *
 * BLE topology, read from an IBBQ-4BW with nRF Connect:
 *   Service: 0000ff00-0000-1000-8000-00805f9b34fb
 *     0xFF01  NOTIFY, READ         probe temperatures  ← what we use
 *     0xFF03  NOTIFY, READ         undecoded
 *     0xFF04  NOTIFY, READ         undecoded
 *     0xFF05  NOTIFY, READ         undecoded
 *     0xFF06  NOTIFY, READ, WRITE  undecoded (the only writable char)
 *   Battery: standard 0x2A19 (base class handles it)
 *
 * 0xFF01 packet format — one little-endian uint16 per probe, in order:
 *   0x7FFE          = socket empty / probe not connected
 *   otherwise       = temperature in TENTHS OF FAHRENHEIT
 *
 * Reference sample from the reporter's unit, probe 1 connected in a room at
 * 24.5 °C, probes 2-4 empty:
 *   F8-02  FE-7F  FE-7F  FE-7F  17-00
 *   0x02F8 = 760 -> 76.0 °F -> 24.4 °C   (24.5 °C is 761 tenths-°F)
 * Tenths of Celsius would have read 245, which appears nowhere in the packet,
 * so the Fahrenheit scale is what matches the observed reading.
 *
 * The Fahrenheit scale is fixed on the wire, not a display setting. The unit
 * can only be changed in Inkbird's own app, and the reporter confirmed that
 * toggling it there leaves 0xFF01 reporting Fahrenheit either way, so no unit
 * flag has to be read. Verified on hardware for the IBBQ-4BW; the name match
 * also claims sibling BW models on the assumption they share the protocol.
 *
 * The trailing 0x0017 (= 23) is not decoded. It may be an ambient reading in
 * whole °C or a sequence counter; either way we never read past the probes.
 */
export class InkbirdIbbq4bwThermometer extends TemperatureDevice {
  public static readonly SERVICE_UUID = '0000ff00-0000-1000-8000-00805f9b34fb';
  public static readonly TEMP_CHAR_UUID =
    '0000ff01-0000-1000-8000-00805f9b34fb';

  /** Value reported for a socket with no probe plugged in. */
  private static readonly NO_PROBE = 0x7ffe;

  /**
   * Probes are read from the front of the packet only. The 4BW carries four,
   * and stopping there avoids mistaking the undecoded trailing field for a
   * fifth probe. A hypothetical 6-probe BW unit would still report correctly
   * from any of its first four sockets.
   */
  private static readonly MAX_PROBES = 4;

  /** Two bytes per probe. */
  private static readonly BYTES_PER_PROBE = 2;

  /**
   * Plausible window for a connected probe once converted to °C. Anything
   * outside it is treated as an empty or faulty socket rather than a reading.
   */
  private static readonly MIN_PLAUSIBLE_C = -20;
  private static readonly MAX_PLAUSIBLE_C = 350;

  private logger: Logger;

  constructor(data: PeripheralData) {
    super(data);
    this.logger = new Logger('InkbirdIbbq4bwThermometer');
    this.connect();
  }

  /**
   * Matches the BW series, which advertises names like "Inkbird@IBBQ-4BW".
   * InkbirdIbbqThermometer deliberately rejects the same names so the two
   * cannot both claim a device.
   */
  public static test(device: any): boolean {
    if (!device?.name) {
      return false;
    }
    const lower = device.name.toLowerCase();
    return lower.includes('ibbq') && lower.includes('bw');
  }

  public connect(): void {
    this.attachNotification();
  }

  public disconnect(): void {
    this.detachNotification();
  }

  private attachNotification(): void {
    ble.startNotification(
      this.device_id,
      InkbirdIbbq4bwThermometer.SERVICE_UUID,
      InkbirdIbbq4bwThermometer.TEMP_CHAR_UUID,
      (_data: ArrayBuffer) => {
        this.parsePacket(new Uint8Array(_data));
      },
      (_err: any) => {
        this.logger.log('iBBQ-BW notification error: ' + JSON.stringify(_err));
      },
    );
  }

  private static fahrenheitTenthsToCelsius(raw: number): number {
    return ((raw / 10 - 32) * 5) / 9;
  }

  private parsePacket(data: Uint8Array): void {
    const probeCount = Math.min(
      InkbirdIbbq4bwThermometer.MAX_PROBES,
      Math.floor(data.length / InkbirdIbbq4bwThermometer.BYTES_PER_PROBE),
    );

    for (let probe = 0; probe < probeCount; probe++) {
      const offset = probe * InkbirdIbbq4bwThermometer.BYTES_PER_PROBE;
      const raw = data[offset] | (data[offset + 1] << 8);

      if (raw === InkbirdIbbq4bwThermometer.NO_PROBE) {
        continue;
      }

      const tempC = InkbirdIbbq4bwThermometer.fahrenheitTenthsToCelsius(raw);
      if (
        tempC <= InkbirdIbbq4bwThermometer.MIN_PLAUSIBLE_C ||
        tempC >= InkbirdIbbq4bwThermometer.MAX_PLAUSIBLE_C
      ) {
        continue;
      }

      this.logger.log(
        `iBBQ-BW probe ${probe + 1}: raw=${raw} -> ${tempC.toFixed(1)}°C`,
      );
      // Report the first connected probe and stop.
      this.setTemperature(tempC, data);
      return;
    }
  }

  private detachNotification(): void {
    ble.stopNotification(
      this.device_id,
      InkbirdIbbq4bwThermometer.SERVICE_UUID,
      InkbirdIbbq4bwThermometer.TEMP_CHAR_UUID,
      (_e: any) => {},
      (_e: any) => {},
    );
  }
}
