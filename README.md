# NP-Hard Feelings

NP-Hard Feelings is a playful, deterministic web artifact built on Gąsieniec,
Smith, and Wild's paper [*Polyamorous Scheduling*](https://arxiv.org/abs/2403.00465).
An append-only event log feeds the same zero-dependency scheduler in the page,
the ceremony tools, the bot composer, and the tests.

Run the full test suite from this directory:

```sh
node --test
```

Build the sealed, self-contained snapshot:

```sh
node tools/build.mjs
```

Useful local tools:

```sh
node tools/ceremony.mjs propose --who new_handle --seed 1 --at-beat 500
node tools/ceremony.mjs apply --file proposal.json --beat 501
node tools/ceremony.mjs strike --who old_handle --beat 502
node tools/bot.mjs drafts --from-beat 0 --to-beat 500
```

Browsers block the page's `state.json` fetch when opened with `file://`. For
development, serve the directory and open the printed local URL instead:

```sh
python3 -m http.server
```

The generated `dist/index.html` embeds its log and can be opened directly.
