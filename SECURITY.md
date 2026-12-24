# Security Policy

## Supported versions

Nothing has been released yet, so fixes only go to `main`. After that, the
latest release is supported.

## Reporting a vulnerability

Please do not describe a vulnerability in a public issue. Open the
[security advisories](https://github.com/hirokazumiyaji/container-ts/security/advisories)
of this repository and select **Report a vulnerability**.

If that is not offered, open an issue that only asks for a private channel, and
wait for an invitation before you share any details.

Include the affected version, the backend and its version, the impact, and a
minimal reproduction.

## What the library protects against

Containers and images are not trusted. What they control must not lead to
running a command, or to reading or changing a file, on the host. That includes
their output, their files, and their labels. The library must not remove
anything it did not create either, and must not show values of `env` to other
users of the machine.

The code that calls the library, its options, the environment variables, and the
Docker daemon or Apple Container itself are trusted. Options such as
`privileged` and `mounts` give a container access to its host on purpose.
