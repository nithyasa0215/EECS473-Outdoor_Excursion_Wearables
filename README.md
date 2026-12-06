Hi, EECS 473 staff (or anyone else interested in our project)!

Our project was to create outdoor excursion wearables that can be used by anyone who wants to check in on a group to help keep them safe or find someone within a given range (~700 m in our testing) using their phone's built-in compass and distance calculated from GPS coordinates shared over LoRa. Each group sets a leader and up to four followers (given our budget). The leader can then check in on the followers or find them by following the direction shown in the app! We hope this project can help families, hiking groups, and maybe even pets stay safe during their outdoor excursions.

<p align="center">
  <img width="324" height="259" alt="Screenshot 2026-12-05 at 10 38 41 PM" src="https://github.com/user-attachments/assets/c86e6214-670c-403e-b939-2198ad4ed941" />
</p>

Meshtastic uses LoRa, a low-power, long-range wireless communication technology. Our project uses GPS to determine a set of coordinates for each wearable, and then calculates how far apart they are using the Haversine formula. LoRa is used to send GPS fixes to the leader's wearable, which then sends those values to the leader's phone over BLE. After getting a GPS fix from both wearables, the application uses the Haversine formula to calculate distance and the phone's built-in compass to orient the direction shown on screen. LoRa is also used to send check-ins to each of the followers. A follower's blue LED flashes when they receive a check-in. The follower confirms that they are doing OK by pressing the S1 button. In an emergency, if a follower needs help, they can press the S2 button to send an alert over LoRa to the leader's wearable. The leader device will flash red, and an alert then appears on the leader's phone.

We have tried to organize our project into two folders, **Firmware and App**.

The firmware we used is primarily from Meshtastic. [Meshtastic documentation](https://meshtastic.org/docs/introduction/)

We have a `WEARABLE` patch that you can apply to the Meshtastic firmware. It includes our project's firmware modifications. The directions for applying the patch are in the firmware README. [Firmware README](firmware/README.md) · [Wearable patch](firmware/wearable.patch)

The app has five main parts: screens and controls, app state, Bluetooth transport, the Meshtastic protocol, and distance, direction, and alerts. The screens and controls are connected to the app state, which works like a state machine and lets us control what the app shows. The Bluetooth transport lets us connect to our leader device via BLE, and Capacitor provides the native Bluetooth bridge. `link.ts` turns actions into Meshtastic commands for sending a check-in, requesting a GPS fix, or writing settings. It also interprets incoming packets. `setup.ts` describes the shared group settings. `geo.ts` calculates distance using the Haversine formula. The dashboard uses fresh radio GPS fixes for distance and the device's compass to orient the arrow. The Swift code provides native heading and notifications!

Packets that our application uses:

| Packet type | What it contains | How Excursion uses it |
| --- | --- | --- |
| `TEXT_MESSAGE_APP` | UTF-8 text such as `CHECK IN`, `OK`, or `NEED HELP`. Excursion appends a bell byte (`0x07`) to check-in and help messages. | Sends a check-in or records the follower's reply. |
| `POSITION_APP` | A Protobuf `Position` message. Latitude and longitude are integers scaled by 10⁷. It can also carry a timestamp, altitude, and GPS fix details. | Uses the two wearables' coordinates to calculate distance and bearing, and uses the age of the fix to decide whether to show live guidance. |
| `ROUTING_APP` | A routing result and a `request_id` that points back to the original packet. | Matches an acknowledgment or failure to the check-in that was sent. |
| `NODEINFO_APP` | A Protobuf `User` message with the radio's identity and its long and short names. | Gives discovered radios readable names in the app. |
| `TELEMETRY_APP` | Device metrics such as battery level and voltage, when reported. | Reads battery information from the radio. |
| `ADMIN_APP` | A Protobuf `AdminMessage` containing a command and its settings, such as the channel, LoRa preset, or GPS configuration. | Applies group settings to the connected radio during setup. |
