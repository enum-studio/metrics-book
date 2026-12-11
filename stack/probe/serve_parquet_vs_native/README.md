# Serving Parquet views against native tables

Evidence for `docs/decisions/serve_storage.md`. `bench.py` builds a synthetic
mart (`gen`), rewrites it in other layouts (`layouts`), writes the serving files
(`serve`), and times a 13-query page per option in fresh processes (`run`),
hashing every answer. Run it on a test VM, never beside other work:

```bash
python bench.py all --root <folder> --orders 50000000 --rounds 3 --passes 4 --out results.json
python bench.py clean --root <folder>
```

The 50 million order run writes about 23 GB under `<folder>`. Each result
carries the host load average before and after.
