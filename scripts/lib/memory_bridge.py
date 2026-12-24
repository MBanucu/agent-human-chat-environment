#!/usr/bin/env python3
"""Read-only bridge to Hermes memory layers.

Loads HERMES_HOME/.env itself; never prints or returns secret values.
Runs under /data/data/com.termux/files/usr/lib/hermes-agent/venv/bin/python3.
"""
import argparse
import json
import os
import pathlib
import sys


def _load_env(env_path: str) -> None:
    """Load a .env file into os.environ without ever exposing its values in output."""
    try:
        with open(env_path, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#') or '=' not in line:
                    continue
                key, value = line.split('=', 1)
                os.environ[key.strip()] = value.strip()
    except (OSError, UnicodeDecodeError):
        pass


def _hermes_home() -> pathlib.Path:
    """Return the HERMES_HOME directory, defaulting to ~/hermes-trial/home."""
    raw = os.environ.get('HERMES_HOME', '~/hermes-trial/home')
    if raw.startswith('~'):
        raw = os.path.expanduser(raw)
    return pathlib.Path(raw).resolve()


def _memory_dir() -> pathlib.Path:
    """Return the ~/hermes-memory directory."""
    home = pathlib.Path.home()
    memory = home / 'hermes-memory'
    if not memory.exists():
        memory = _hermes_home() / 'memories'
    return memory.resolve()


def _read_file(path: pathlib.Path) -> str:
    """Read a text file, raising on missing files."""
    try:
        return path.read_text(encoding='utf-8')
    except FileNotFoundError:
        raise FileNotFoundError(f'file not found: {path}')
    except OSError as exc:
        raise OSError(f'cannot read {path}: {exc}')


def handle_recall(args: argparse.Namespace) -> int:
    """Handle the recall subcommand via the HermesMemoryBridge tool."""
    try:
        from hindsight_lite.hermes import HermesMemoryBridge
    except ImportError as exc:
        print(f'error: cannot import HermesMemoryBridge: {exc}', file=sys.stderr)
        return 1

    bridge = HermesMemoryBridge()
    try:
        bridge.initialize(hermes_home=str(_hermes_home()))
    except Exception as exc:
        print(f'error: bridge initialization failed: {exc}', file=sys.stderr)
        return 1

    try:
        result = bridge.tool('hmem_recall', args={'query': args.query, 'limit': args.limit,
                              'since': args.since, 'until': args.until})
        print(result)
    except Exception as exc:
        print(f'error: recall failed: {exc}', file=sys.stderr)
        return 1
    return 0


def handle_status(args: argparse.Namespace) -> int:
    """Handle the status subcommand via the HermesMemoryBridge tool."""
    try:
        from hindsight_lite.hermes import HermesMemoryBridge
    except ImportError as exc:
        print(f'error: cannot import HermesMemoryBridge: {exc}', file=sys.stderr)
        return 1

    bridge = HermesMemoryBridge()
    try:
        bridge.initialize(hermes_home=str(_hermes_home()))
    except Exception as exc:
        print(f'error: bridge initialization failed: {exc}', file=sys.stderr)
        return 1

    try:
        result = bridge.tool('hmem_status', args={})
        print(result)
    except Exception as exc:
        print(f'error: status failed: {exc}', file=sys.stderr)
        return 1
    return 0


def main() -> int:
    """Parse arguments and dispatch to the appropriate handler."""
    env_path = os.path.join(str(_hermes_home()), '.env')
    _load_env(env_path)

    parser = argparse.ArgumentParser(
        prog='memory_bridge.py',
        description='Read-only bridge to Hermes memory layers.',
        add_help=False,
    )

    subparsers = parser.add_subparsers(dest='command')

    recall_parser = subparsers.add_parser('recall', add_help=False)
    recall_parser.add_argument('query', help='search query')
    recall_parser.add_argument('--limit', type=int, default=10, help='max results')
    recall_parser.add_argument('--since', type=str, default=None, help='ISO timestamp')
    recall_parser.add_argument('--until', type=str, default=None, help='ISO timestamp')

    subparsers.add_parser('status', add_help=False)

    try:
        args = parser.parse_args()
    except SystemExit as exc:
        if exc.code != 0:
            parser.print_usage(file=sys.stderr)
        return 2

    if args.command == 'recall':
        if not args.query:
            print('error: recall requires a query argument', file=sys.stderr)
            return 2
        if args.limit < 1 or args.limit > 100:
            print('error: --limit must be between 1 and 100', file=sys.stderr)
            return 2
        return handle_recall(args)

    if args.command == 'status':
        return handle_status(args)

    print('error: unknown command', file=sys.stderr)
    parser.print_usage(file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main())
