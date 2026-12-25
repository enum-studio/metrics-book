"""An action's handler: the process it runs in, and the side that serves it.

`child.py` is the handler's process, `confine.py` takes its rights away,
`protocol.py` is the pipe between the two, and `host.py` answers it. The sender in the
jobs container and `mb actions test` use the same four.
"""
