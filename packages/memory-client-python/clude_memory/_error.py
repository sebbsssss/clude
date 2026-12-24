from typing import Optional


class CludeError(Exception):
    """A call that did not succeed. Look at ``code``, it never changes. The message may.

    Without an answer from Clude, ``status`` is None and ``code`` is "connection" or "timeout".
    Tell us ``request_id`` when you ask for help.
    """

    def __init__(self, message: str, code: str, status: Optional[int] = None, request_id: Optional[str] = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.request_id = request_id
