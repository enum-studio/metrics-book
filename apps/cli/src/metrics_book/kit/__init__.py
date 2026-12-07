"""The design kit (docs/specs/2026-12-07-design-kit.md): the file checks of K6
layer 1 (css reads the declarations of a report or a custom block, checks finds
the literals and the misused roles in them, and files names what a project holds
of both), and the components of K3 (block, the kit block mb fmt writes into
reports; components, the manifest `mb help components` and `mb kit components`
read).

This package imports nothing of its own: palettes.reports imports kit.block, so
what reads palettes lives in a module of its own (files).
"""
