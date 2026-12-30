# elabox docs

## Using elabox

- [Install elabox](./user/install.md): requirements, first start, language and theme, updates
- [Notes and publishing](./user/notes-and-publishing.md): find, write, and compare notes, then publish them to eLabFTW
- [Files and bookings](./user/files-and-bookings.md): the research folder, previews, figures, and shared equipment
- [AI agents and the CLI](./user/agents.md): connect an external agent, and what it can and cannot do
- [Remote access](./user/remote-access.md): use your notes from a phone or another computer

## Working on elabox

Start with the [development runbook](./operations/development.md).

Internal docs record architectural decisions, safety boundaries, proof assumptions, and traps that the source alone does not explain. Most code changes do not need an update here.

### Internals

- [Overview](./internals/overview.md): packages, storage, file access, previews, and the web client
- [Publishing and Lean](./internals/publishing-and-lean.md): the Outbox, review and approval, and what is formally proved
- [Remote security](./internals/remote-security.md): sessions, permissions, direct connections, and the relay

### Runbooks

- [Development](./operations/development.md): set up, build, check, and test
- [Release](./operations/release.md): package, sign, and publish the desktop app
