# Wearable firmware for Meshtastic

The ESP32-S3 wearable runs [Meshtastic firmware](https://github.com/meshtastic/firmware). Meshtastic provides the LoRa mesh, Bluetooth protocol, packet routing, GPS position sharing, and radio configuration. This folder contains our changes for the custom wearable PCB and its physical check-in controls. The patch uses Meshtastic's original directory structure and includes only our board variant and edits to shared code. The upstream checkout provides all other source and build dependencies.

## Download and build

Install Git and [PlatformIO](https://platformio.org/install). From the root of this submission, run the following commands. They create the Meshtastic checkout next to this repository.

```sh
excursion_repo="$PWD"
git clone https://github.com/meshtastic/firmware.git ../meshtastic-firmware
cd ../meshtastic-firmware
git checkout 647831b251fb2349a8ce85d78490874ccb3bffac
git submodule update --init --recursive
git apply --check "$excursion_repo/firmware/wearable.patch"
git apply "$excursion_repo/firmware/wearable.patch"
pio run -e WEARABLE
```

Use the pinned revision for this patch. For an unmodified Meshtastic build, skip both `git apply` commands and select the PlatformIO environment for your supported radio. See the [upstream firmware build guide](https://meshtastic.org/docs/development/firmware/build/).

To flash the custom PCB, connect it by USB, select its serial port with `pio device list`, and run `pio run -e WEARABLE -t upload --upload-port <serial-port>`, replacing `<serial-port>` with the actual port. Use the Excursion app to apply matching group settings to the leader and followers.

## What we changed

| Upstream path | Project change |
| --- | --- |
| `variants/esp32s3/WEARABLE/` | Defines the custom board, with SX1262 LoRa, u-blox GPS, DRV2605 haptics, a status LED, battery sensing, and physical buttons. |
| `src/input/InputBroker.cpp` | Routes S1 to the OK reply and S2 to the help reply using Meshtastic's existing button handling. |
| `src/modules/ExternalNotificationModule.cpp` and `.h` | Recognizes check-in and help messages, drives LED and vibration, remembers the last check-in sender and channel, and sends button replies using the Meshtastic text-message port. A disconnected follower blinks blue for a check-in. A direct help message triggers red. |
| `src/mesh/NodeDB.cpp` | Gives new custom devices a Wearable name and preserves a peer's last valid position when a no-fix report arrives. |
| `test/test_nodedb_v25_roundtrip/test_main.cpp` | Checks that a no-fix report leaves the saved position intact. |

For a standalone follower, send a check-in from the leader first so the wearable learns where to send button replies. With the follower disconnected from a phone, S1 sends `OK` and S2 sends `NEED HELP`. If the follower is connected to Excursion, use the app's reply controls.

The firmware changes are distributed under Meshtastic's [GNU GPL v3 license](LICENSE).
