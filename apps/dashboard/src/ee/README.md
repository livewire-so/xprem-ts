# Dashboard enterprise screens (clean-room stub)

This directory contains clean-room stub replacements for the enterprise
dashboard screens. Each stub was written from the MIT import points and the
community fallback semantics in `docs/porting/compatibility.md` and
`docs/porting/stage7-distribution.md` section 5; no enterprise original was
read.

Community behavior is fail-closed: enterprise pages render a community
notice, enterprise sections and controls stay hidden, and permissions fall
back to the community admin/member model with role-based access disabled.
