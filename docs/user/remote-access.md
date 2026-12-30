# Remote access

You can use the notes on one computer, the **host**, from a phone, a tablet, or another computer. Notes, files, and the API key stay on the host, which must be awake with elabox running.

Remote access is off by default. All controls are in **Settings → Other devices** on the host.

## Choose a connection

| You have                                  | Use                                                         | Set up                    |
| ----------------------------------------- | ----------------------------------------------------------- | ------------------------- |
| Tailscale on both devices, same account   | [Your Tailscale devices](#your-tailscale-devices)           | None                      |
| Two computers on the same LAN or VPN      | [Pairing or invite code](#another-computer-on-a-lan-or-vpn) | 6 digits, or one code     |
| Any network, or a phone without Tailscale | [Cloudflare relay](#from-anywhere-over-cloudflare)          | A free Cloudflare account |

For the first two, set **Connections from other devices** to **On**. This opens port 41140 (TCP and UDP) on the host. The Cloudflare relay works with this switched off.

## Permissions

Each device has one of two permissions:

- **Read only**: view notes, entries, bookings, and the files shown in notes.
- **Can edit**: also write notes, browse both folders, see the history, book equipment, and publish to eLabFTW.

You can change a permission at any time, also while the device is connected. **Remove** ends a paired device's access and clears its keys and offline copies once it next reaches the host. **Block** refuses a single Tailscale device.

Settings of the host, such as its folders and remote access itself, can only be changed on the host.

## Your Tailscale devices

Devices signed in to your own Tailscale account need no pairing. They start with **Can edit**; change this for all of them under **My Tailscale devices**, or for each one after it has connected.

- **On a phone or in a browser:** press **Copy link** or **Show QR** on the host and open the link.
- **On another computer with elabox:** open **Settings → Other devices → Connect to another PC**, press **Find a PC**, and choose the host.

Shared devices, tagged devices, and devices of other people are refused. If a shared computer is signed in to your Tailscale account, choose **Read only** or **Off**.

## Another computer on a LAN or VPN

**With 6 digits**, when you can see both screens:

1. On the host, press **Start accepting** under **Add a device**.
2. On the other computer, open **Connect to another PC**, press **Find a PC**, and choose the host.
3. Type the 6 digits the host shows.
4. On the host, choose **Allow read only** or **Allow editing**.

The host accepts new devices only while its dialog is open, for 10 minutes at most.

**With an invite code**, when nobody is at the host: choose the permission, press **Copy invite code**, and send the code privately. On the other computer, paste it under **Connect to another PC → Find a PC → Not in the list?**. It works for one device within 24 hours.

A computer that is connected to a host shows only the host's notes. To return to its own, open **Settings → Appearance** and choose **Disconnect and use the notes of this PC**.

## From anywhere over Cloudflare

This route uses a small relay in your own Cloudflare account. Everything between your device and the host is end-to-end encrypted, so the relay cannot read it.

1. On the host, open **Cloudflare relay** and press **Create an API token in Cloudflare**. The page opens with the needed permissions filled in: `account_settings:read` and `workers_scripts:edit`.
2. Paste the token. elabox sets up the relay in about a minute and does not keep the token. You can delete it in Cloudflare afterwards.
3. Scan the QR code, or open the link on the other device. In elabox on another computer, paste the link under **Not in the list?**.
4. Check that both screens show the same 6 digits, then choose **Allow read only** or **Allow editing** on the host.

To add another device later, press **Pair a device**. On an iPhone or iPad, follow the prompt to add the page to the Home Screen before pairing.

Anyone with the link can ask to be paired while the pairing dialog is open, but nobody gets in without your approval on the host. **Disconnect** stops using the relay; the Worker itself stays in your Cloudflare account until you delete it there.

## Without a connection

A paired device keeps copies of what it has shown and displays them read-only while the host is away. A browser connected through Tailscale keeps no copies.
