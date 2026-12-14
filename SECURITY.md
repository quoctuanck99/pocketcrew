# Security policy

pocketcrew runs Claude Code, and therefore arbitrary commands, on the machine it is installed on,
on behalf of whoever can talk to it on Telegram. Its security boundary is:

- only allow-listed Telegram user ids, in private chats, can use the bot;
- sessions are created only inside the configured workspace roots;
- actions that Claude Code's permission mode doesn't auto-approve require an explicit tap;
- the local MCP server accepts only per-endpoint tokens on `127.0.0.1`.

A way around any of these (e.g. an unlisted user getting a response that runs work, escaping the
workspace roots, approving or bypassing a permission prompt without the user, reading another
endpoint's token, or leaking the bot token) is a vulnerability.

## Reporting

Please report vulnerabilities privately through GitHub:
**Security → Report a vulnerability** on
[the repository](https://github.com/quoctuanck99/pocketcrew/security/advisories/new).
Don't open a public issue. You'll get a reply within a week.

## Supported versions

Fixes go into the latest release.
