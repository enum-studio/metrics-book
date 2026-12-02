"""What can go wrong in `mb skills`; the command reports each as one message."""


class SkillsError(Exception):
    pass


class LockError(SkillsError):
    pass


class UnsafeArchiveError(SkillsError):
    pass


class UpstreamError(SkillsError):
    pass
