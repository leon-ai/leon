"""Serve only structured commands in a conversation-bound Browser Harness process."""

import io
import json
import os
import runpy
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from browser_harness import helpers
from browser_harness.admin import ensure_daemon


def serve():
    """Reuse the upstream imports, never an arbitrary script's namespace."""
    runtime = runpy.run_path(str(Path(__file__).with_name('browser-use-runtime.py')), init_globals=vars(helpers))
    for line in sys.stdin:
        request = json.loads(line)
        output, diagnostics = io.StringIO(), io.StringIO()
        status = 0
        with redirect_stdout(output), redirect_stderr(diagnostics):
            try:
                # Recheck the configured endpoint even if the daemon has restarted.
                ensure_daemon()
                os.environ.update(request['journals'])
                runtime['_leon_command'](request['name'], request['parameters'])
            except SystemExit as error:
                status = error.code or 1
            except Exception as error:
                status = 1
                print(error, file=diagnostics)
        print(json.dumps(dict(exitCode=status, stdout=output.getvalue(), stderr=diagnostics.getvalue())), flush=True)


if __name__ == '__main__':
    serve()
