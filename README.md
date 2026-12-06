# EECS 473 Outdoor Excursion Wearables

Hi, EECS 473 staff and everyone interested in our project!

We built Excursion to help groups check in and locate one another outdoors. One person carries the leader wearable and connects it to their phone. Our prototype supported up to four followers, based on our hardware budget. We tested radio communication at approximately 700 m. We designed the project with hiking groups, families, and other outdoor groups in mind.

## How it works

Each wearable gets its own GPS coordinates. The follower wearables send their position reports to the leader wearable over LoRa, a low-power, long-range radio technology. The leader wearable passes those reports and its own GPS fix to the phone over Bluetooth Low Energy (BLE). The app uses the **Haversine formula** to calculate the surface distance between the two fixes. It separately calculates the bearing from the leader to the follower and uses the phone’s compass heading to orient the arrow on screen.

The leader can send a check-in to each follower. When a standalone follower wearable receives the check-in, its LED flashes blue. The follower can press **S1** to reply **OK** or **S2** to send **NEED HELP**. The reply goes over LoRa to the leader wearable and then over BLE to the leader’s phone. A help reply appears as an alert in the app. The dashboard tracks the radio’s delivery acknowledgment separately from the follower’s response.

## Repository layout

- **`firmware/`** contains our `WEARABLE` patch for Meshtastic. Meshtastic provides the mesh routing, LoRa communication, GPS reporting, and radio protocol. Our changes define the custom board and implement the physical check-in buttons and alerts. The firmware README explains how to download the upstream source and apply the patch. [Firmware setup](firmware/README.md) · [Wearable patch](firmware/wearable.patch) · [Meshtastic documentation](https://meshtastic.org/docs/introduction/)
- **`app/`** contains the Excursion app, its Capacitor and Xcode project, and its tests. [App source](app/)

## App structure

| Part | What it does |
| --- | --- |
| Screens and controls | Shows the leader dashboard, follower reply controls, and radio setup. [App screens](app/src/components/excursion/) |
| App state | Tracks the Bluetooth connection, known followers, check-in delivery, and replies. The screens update as that state changes. [App client](app/src/lib/ble/app-client.ts) |
| Bluetooth transport | Discovers and connects to the nearby wearable and exchanges messages over BLE. Capacitor provides the bridge to native Bluetooth. [Native transport](app/src/lib/ble/native-transport.ts) |
| Meshtastic protocol | Translates app actions into check-ins, position requests, and configuration commands, and decodes incoming packets. [Protocol link](app/src/lib/meshtastic/link.ts) · [Group settings](app/src/lib/meshtastic/setup.ts) |
| Distance, direction, and alerts | Calculates distance and bearing from fresh GPS fixes. The Swift code provides native compass heading and local notifications. [Geographic calculations](app/src/lib/geo.ts) · [Native heading and alerts](app/ios/App/App/SceneDelegate.swift) |

## Meshtastic packet types used by Excursion

| Packet type | What it contains | How Excursion uses it |
| --- | --- | --- |
| `TEXT_MESSAGE_APP` | UTF-8 text such as `CHECK IN`, `OK`, or `NEED HELP`. Check-in and help messages include a bell byte (`0x07`). | Sends check-ins and carries follower replies. |
| `POSITION_APP` | A Protobuf `Position` message with latitude and longitude stored as integers scaled by 10⁷. It can also carry timestamps, altitude, and GPS fix details. | Calculates distance and bearing from the wearables’ positions and checks whether each fix is fresh enough for live guidance. |
| `ROUTING_APP` | A routing result and a `request_id` that identifies the original packet. | Matches a delivery acknowledgment or routing failure to a check-in. |
| `NODEINFO_APP` | A Protobuf `User` message with the radio’s identity and its long and short names. | Displays names for discovered radios. |
| `TELEMETRY_APP` | Device metrics such as battery level and voltage, when reported. | Reads battery information from the radio. |
| `ADMIN_APP` | A Protobuf `AdminMessage` with a command and any associated settings, such as the channel, LoRa preset, or GPS configuration. | Applies group settings to the connected radio during setup. |
