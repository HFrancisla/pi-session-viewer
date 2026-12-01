## Hard rules

- **Ground truth is current state**: Documentation and code comments describe only currently active implementations and business rules. Do not retain historical change logs, temporary plans, or deprecated approaches.
- **No unauthorized changes**: Never revert existing changes without explicit user instructions, and never solidify unconfirmed implementation deviations into business rules.
- **Keep the local Pi package runnable**: `dist/extension/index.js` and `dist/web` are live runtime assets when this repository is registered directly with Pi. Routine cleanup, review, and commit-finalization work must not remove the live `dist`. One-shot build commands may replace it only through the staged build flow after validation. `npm run dev:pi` must establish and verify a complete Pi build before starting direct watch mode; failed watch rebuilds must preserve the previous live assets instead of pre-clearing them. Any task that changes Pi build/loading behavior must finish with `npm run check:pi`.
- **Separate Web HMR from Pi integration development**: Use `npm run dev` / `npm run dev:web` for routine Viewer UI work; this serves `src/web` through Vite HMR and does not consume `dist/web`. Use `npm run dev:pi` only when validating the real local Pi package path, extension lifecycle, request observation, or packaged assets. Do not redirect the production `/session-viewer` path to a dev server implicitly.

## Language

- Default to **Chinese** for conversations, documentation, code comments, and issue/spec tracking.
- Context documents (`GLOSSARY.md`) must provide both Chinese and English terminology for easy code mapping.

## Project status

This project is under active development. Prioritize the optimal architecture; backward compatibility is not required.

## File references

Use standard relative paths when referencing internal code or files in Markdown: use `./filename` for files in the same directory and `../` or `../../` for files in parent directories. Avoid `file://`, URL-encoded paths, and `~/`-style paths.

## Agent skills

### Issue tracker

Issues and specs are tracked in this repo's GitHub Issues; use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five canonical triage labels with the matching strings listed in the repo configuration. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context domain docs: read the root `GLOSSARY.md` and relevant ADRs under `docs/adr/`. See `docs/agents/domain.md`.
