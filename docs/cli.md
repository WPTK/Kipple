# The command line and the web app

Kipple has a handful of command-line subcommands. Everything a person does day to day has a place in the web app, and
the command line is for scripted deploys and recovery. The commands run inside the container; the form is
`docker exec kipple /kipple <command>` on the running container, or
`docker compose run --rm -T --no-deps kipple <command>` on a stopped service (see [deploy.md](deploy.md)).

| Command | What it does | In the web app |
|---|---|---|
| `kipple serve` | Runs the server. It is the container's entry point. `--listen ADDR` (default `:1919`) and `--data DIR` (default `/data`) are for running the binary yourself; the image needs neither. | Not a feature: the container starts it. |
| `kipple import` | Imports an OPML file, with `-mark-read-older-than-days` and `-move-existing`. | Feeds, **Import feeds from a file (OPML)**, with the same two choices. |
| `kipple api-password` | Prints a new Reader API password once. | Settings, Account & Devices, **Generate new app password**. |
| `kipple password` | Sets the web password from the command line. | Settings, Account & Devices, **Set web password** (or **Change web password**), while you can sign in. **No web path for recovery, on purpose.** |
| `kipple restore` | Restores a backup zip or snapshot over the library. | The setup wizard restores on a new server; Settings, Account & Devices, **Reset Kipple** returns to the wizard on an existing one. See [restore.md](restore.md). |
| `kipple healthcheck` | Exits 0 when the server answers; the container's health check runs it. `--listen ADDR` names the address a server you started with `--listen` uses. | Not a feature. |
| `kipple address` | Prints the public address, the other names for this server, the proxy addresses and whether Cloudflare Access is on. `kipple address clear <public-url\|allowed-hosts\|proxies\|access\|all> --yes` empties entries, says which were empty already, and ends by telling you to restart Kipple (`docker restart kipple`). It refuses to clear Cloudflare Access for an account with no web password: run `kipple password` first. Safe while the server runs. | Settings, Advanced, Address and access. **No web path for recovery, on purpose:** a wrong entry here can keep you out of the page itself. |
| `kipple version` | Prints the version, as `kipple --version` does; `-v` adds the schema number and build details. | Settings, About. |
| `kipple help` | Lists the commands with their options. `--help` or `-h` with any command prints the same. | Not a feature. |

Kipple reads no environment variable. `import`, `restore`, `password`, `api-password` and `address` take `--data DIR` too (default `/data`).

## Why password recovery stays on the command line

`kipple password` is the way back in when the web password is lost. A web page that did the same would let anyone who
can reach the address take the account over, and Kipple is often published behind a tunnel or proxy, so recovery needs
access to the machine that runs it. Changing a password you know is a web feature; recovering one you do not is not.
See [deploy.md](deploy.md#reset-the-web-password).

`kipple address` is the same kind of recovery: a wrong public address, host name, proxy address or Cloudflare Access
entry can keep you from the page that would fix it, so the command line empties it. Kipple reads these settings when
it starts, so restart it afterwards.
