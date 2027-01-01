Shared first-party assets that more than one built-in package needs.

Keep package-specific assets inside the package (`plugins/<id>/assets/`). Only
put a file here when several packages genuinely share it; nothing in this
directory is discovered as a skill.
