# SSH Sessions

[![Test and build on main](https://github.com/nognight/vscode-ssh-sessions/actions/workflows/build-vsix.yml/badge.svg?branch=main)](https://github.com/nognight/vscode-ssh-sessions/actions/workflows/build-vsix.yml)

Install the VSIX using **Extensions → … → Install from VSIX** in desktop VS Code 1.85 or later. Open a trusted local folder and expand **SSH Sessions** in Explorer. Check that `ssh -V` works on your PATH.

- Choose **Add Host** to save a destination like `alice@server.example.com` or a Host alias from your SSH config. Leave the port blank to honor SSH config. Right-click a saved host to edit or remove it.
- Hover over a saved host and click **New Session** to open an integrated terminal. Repeat to open another. **Quick Connect** skips saving.
- Select an open row to focus its terminal. Type `exit` to log out or use **Close Session** to terminate the terminal.

## Connect to multiple servers

Run **SSH Sessions: Connect to Multiple Servers** from the Command Palette or click the multiple-windows icon in the SSH Sessions toolbar. Check the saved destinations you want and press Enter. Each SSH client starts independently in its own editor tab. The first tab receives focus. Check each tab for authentication and host verification prompts. Closing one tab leaves the others running.

## Speed up repeated connections

On local Linux and macOS windows, enable `sshSessions.reuseConnections` to let later SSH tabs, SCP transfers and rsync jobs share an open SSH connection to the same destination and jump route. Start a new terminal after changing the setting. The first login still authenticates normally. Reuse can skip another handshake and authentication prompt while that connection is open. This is off by default.

Each window uses a private socket directory. Closing the first terminal may disrupt dependent sessions or wait for them to finish. Leave reuse off if each session should authenticate separately. Opening multiple tabs together also batches the sidebar update.

## Keep connections alive

By default, SSH sends a keepalive after 30 seconds of inactivity and allows three unanswered probes. In VS Code Settings, change `sshSessions.keepAliveInterval` to adjust the interval in seconds. Set it to 0 to use your OpenSSH settings. Changes apply to new connections.

If an SSH terminal has been open for at least one minute and the process exits with code 255, the extension waits 10 seconds and retries once. Click **Cancel Reconnect** on the pending row to stop it, or turn off `sshSessions.autoReconnect` in Settings. Normal logout and manually closing a tab do not trigger a retry. Code 255 can also indicate an authentication or configuration error.

A retry opens a fresh terminal with the same session number and destination. You may need to authenticate again. To keep remote programs running across disconnects, start them inside a remote `tmux` session and reattach after reconnecting. SCP transfers are never retried automatically.

## Connect through a jump host

1. Right-click a saved gateway such as `alice@bastion.example.com` and choose **Add Host Through This Server**. Alternatively, run **SSH Sessions: Add Host via Jump Host** to select a gateway or enter one directly.
2. Enter the final destination, for example `bob@10.0.0.8`, and its SSH port. Leave either server's port blank to use its OpenSSH default.
3. Start a session on the entry marked **via**. SSH and SCP use OpenSSH ProxyJump (`-J`). Authenticate to each server as prompted. The gateway must allow TCP forwarding to the destination.

Each route stores a copy of one gateway address and port. Editing or removing the original gateway leaves existing routes intact. Right-click the destination and select **Set or Remove Jump Host** to change the route for future connections. Use local SSH config aliases for server-specific keys or additional routing. SCP repeat history is separate for each route.

## Find and reuse a connection

Select the search icon in SSH Sessions or run **SSH Sessions: Find Host or Session** from the Command Palette. Type a username, host, port or terminal number. Choose **Switch to terminal** to focus a running terminal, **New session** to connect to a saved host, or **Quick Connect** to enter another destination.

Each SSH terminal gets a number for the current window session. Right-click an open terminal in the SSH Sessions view and choose **New Session** to open a second connection to the same destination. Choose **Save Session Host** to keep a Quick Connect destination without retyping it.

Editing a host keeps its position in the list. Ports such as `022` and `22` count as the same port when adding, editing or importing hosts.

## Authentication and terminal lifetime

OpenSSH handles authentication, keys, and host verification. Verify new fingerprints with your administrator. Only destinations and ports are saved in VS Code profile storage. Open rows track terminals launched by this extension during this window session, including login prompts. They do not indicate verified connectivity. Terminals are transient across reloads. In remote windows the integrated terminal may run on the remote machine and use its SSH configuration.

## Development

Open this folder in VS Code and press F5. Run `node --test` for unit and local transfer tests (install rsync and OpenSSH SFTP server on Linux for full coverage). Build with `npx @vscode/vsce package --no-dependencies --allow-missing-repository --skip-license`.

## SCP file transfers

In a local VS Code window, right-click a saved host or open session in SSH Sessions. Use OpenSSH 9+ with `scp` on PATH and SFTP available on the server.

- **Upload File via SCP** lets you select one local file and enter its remote destination, including the filename.
- **Download File via SCP** asks for the remote file path and opens a local Save dialog.

Use an absolute path or a path relative to the remote login directory. Enter spaces literally without quotes. Remote paths support ASCII letters, digits, dots, slashes, underscores, spaces, @, + and hyphens, starting with a letter, digit, slash, dot or underscore. Wildcard patterns are unsupported.

### Incremental folder sync

Set `sshSessions.folderSync` to `rsync` to skip files whose size and modification time match. Install rsync 3.x on both ends and use a local Unix-compatible environment with SSH on PATH. Files with identical size and timestamps but different contents can be skipped. Rsync skips symlinks, includes hidden files and keeps destination-only files. It may overwrite newer destination files. The terminal shows progress and transfer statistics.

The default `scp` mode works without rsync. Single files always use SCP. Repeat uses the current setting and confirms the tool and paths before starting.

### Repeat a one-way folder sync

- **Upload Folder** copies a local folder into an existing remote parent directory. For example, select a local folder named `reports` and enter `/srv` to update `/srv/reports`. Use `.` for the remote login directory.
- **Download Folder** copies a named remote folder into the local parent directory you choose. Enter `/srv/reports` and choose `Downloads` to update `Downloads/reports`.
- **Repeat Last Transfer** reuses the last file or folder transfer started for that target and port in the current window, including failed attempts. Review the paths and direction before confirming. Reloading clears this history. JSON exports exclude it.

In SCP mode each run recopies the full folder in one direction. Matching files can be overwritten even if the destination is newer. Destination-only files remain. Check for hidden files such as `.env` and symbolic links before copying. SCP may follow links outside the selected directory. Folder paths cannot contain `..` segments.

Confirm the destination carefully. Transfers can overwrite existing files. Each transfer opens a separate terminal using the selected host and port. Authentication may be requested again. Press Ctrl+C to interrupt a transfer. An interrupted transfer may leave a partial file.

## Import and export saved hosts

Open **SSH Sessions → … → Export Hosts to JSON** to save a UTF-8 file. On another machine choose **Import Hosts from JSON** from the same menu. Both commands also appear in the Command Palette under **SSH Sessions**.

```json
{
  "version": 1,
  "hosts": [
    { "target": "alice@example.com", "port": "2222" },
    { "target": "work", "port": "" },
    {
      "target": "bob@10.0.0.8",
      "jump": { "target": "alice@bastion.example.com", "port": "2200" }
    }
  ]
}
```

Ports may be numbers or strings from 1 to 65535. Omit the port or use an empty string for SSH defaults. Import checks every entry before saving and skips repeated combinations of target, port and jump host. A blank port stays distinct from an explicit port 22. Import never opens a connection.

The file contains plaintext usernames, destinations and ports. Keep it private. SSH keys, passwords, OpenSSH config, and running terminals are excluded. Set up aliases separately on the destination computer.

## Download a build

[Build VSIX](https://github.com/nognight/vscode-ssh-sessions/actions/workflows/build-vsix.yml) tests on Node.js 22 and 24, then packages and verifies the extension on pushes to main and pull requests targeting main. You can also select **Run workflow** on that page.

Sign in to GitHub, open a successful run on main, and download **ssh-sessions-vsix** under **Artifacts**. Extract the ZIP and select the versioned VSIX in VS Code using **Extensions: Install from VSIX**.
