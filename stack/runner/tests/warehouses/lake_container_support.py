"""A real DuckLake build inside the jobs image, as the jobs lane runs it.

Container tests paste `LAKE_BUILD` into the script a worker (uid 1001) runs. Its
`lake_build(store, marts)` runs `lake_prepare` and `lake_maintain` through the
store as capability-free uid 1000 steps, and writes each mart between them as a
uid 1000 step the way a dbt build writes a table of the lake's `marts` schema.
Nothing fakes the lake, its catalog or the sealed generation publish makes.
"""

LAKE_BUILD = r'''
def lake_build(store, marts, *, seconds=300):
    import json as _json, os as _os, subprocess as _subprocess, sys as _sys
    import tempfile as _tempfile, time as _time
    from metrics_book_runner.identity import child_command as _child_command
    from metrics_book_runner.warehouses import lake as _lake
    from metrics_book_runner.warehouses import raw_copies as _raw_copies

    environment = {'PATH': '/usr/bin:/bin',
                   _lake.EXTENSION_DIRECTORY: _os.environ[_lake.EXTENSION_DIRECTORY]}

    class Context:
        # The app database, which has no copy of a raw lake on record, neither a
        # last copy that passed nor a last try, and no run a cloud warehouse built.
        connection = property(lambda self: self)

        def execute(self, sql, parameters):
            self.row = None if sql == _raw_copies.OUTDATED else (None, None)
            return self

        def fetchone(self):
            return self.row

        def run_watched_step(self, name, kind, argv, env=None, *,
                             timeout_seconds=None, watch=None, secrets=(),
                             pass_fds=()):
            with _tempfile.TemporaryFile() as output:
                process = _subprocess.Popen(
                    _child_command(list(argv)), env=dict(env or {}) | environment,
                    pass_fds=tuple(pass_fds), stdout=output,
                    stderr=_subprocess.STDOUT)
                deadline = _time.monotonic() + seconds
                try:
                    while process.poll() is None:
                        if watch is not None:
                            watch()
                        if _time.monotonic() > deadline:
                            raise TimeoutError(name)
                        _time.sleep(0.02)
                finally:
                    if process.poll() is None:
                        process.kill()
                        process.wait()
                output.seek(0)
                if process.returncode:
                    raise RuntimeError(name + ' exited ' + str(process.returncode)
                                       + ': ' + output.read().decode())

        run_step = run_watched_step

    write = """
import json, os, sys
import duckdb
connection = duckdb.connect(config={
    'extension_directory': os.environ['MB_DUCKDB_EXTENSION_DIR'],
    'autoinstall_known_extensions': False, 'autoload_known_extensions': False})
connection.load_extension('ducklake')
connection.execute("attach 'ducklake:" + sys.argv[1] + "' as lake (data_path '"
                   + sys.argv[2] + "')")
for name, query in json.loads(sys.argv[3]).items():
    connection.execute('create or replace table lake.marts.' + name + ' as ' + query)
connection.close()
"""
    store.prepare_lake(Context())
    _subprocess.run(
        _child_command([_sys.executable, '-c', write, str(store.lake.catalog),
                        store.lake.data_path, _json.dumps(dict(marts))]),
        env=environment, check=True, timeout=seconds)
    store.maintain_lake(Context())
'''
