# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root, or
- **`GLOSSARY-MAP.md`** at the repo root if it exists: it points at one `GLOSSARY.md` per context.
- **`docs/adr/`**: read ADRs touching the area you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; the `/domain-modeling` skill creates them lazily when terms or decisions actually get resolved.

Note: this repo also carries `dsh-doubao-connect-HANDOFF/` (spec + risk map + decision tickets). Those are project-specific decision assets, not the engineering skills' domain docs; read them when working on the pi-ai 1.3.0 compatibility or multi-account pooling work, using `risk-map/map.md` as the entry point.

## File structure

Single-context repo:

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-....md
└── src/
```

## Use the glossary's vocabulary

When output names a domain concept, use the term as defined in `GLOSSARY.md`. If the concept isn't in the glossary yet, that's a signal to reconsider the wording or note a gap for `/domain-modeling`.

## Flag ADR conflicts

If output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007, but worth reopening because…_
