# Contributing to hidebuddy (Web)

Thanks for contributing. Keep changes focused, tested, and documented.

## Prerequisites

- Node.js 22.x
- npm 10+
- Git

## Local setup

```bash
git clone <your-fork-url>
cd web-whiteboard
npm install
npm run dev
```

## Useful scripts

- `npm run dev` - Start Vite dev server.
- `npm run build` - Build production web bundle.
- `npm run preview` - Preview built bundle locally.
- `npm run lint` - Run ESLint.
- `npm run format` - Check Prettier formatting.
- `npm run format:write` - Apply Prettier formatting.
- `npm run test` - Run unit tests (Vitest).
- `npm run test:e2e` - Run Playwright e2e tests.

## Pull requests

1. Create a focused branch.
2. Run `npm run lint` and `npm run test` before opening PR.
3. Add/adjust tests for behavior changes.
4. Update docs if commands or UX changed.

## Security

Do not commit secrets, API keys, or private credentials.
