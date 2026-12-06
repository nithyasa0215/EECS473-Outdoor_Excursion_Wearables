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

</details>
