"""A login service and its setup scripts run only against temporary catalog fixtures."""
import os
import plistlib
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def executable(file, text):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text("#!/bin/sh\n" + text)
    file.chmod(0o755)


def test_keg_installs_the_opt_console_and_bun_with_a_different_bun_first_on_path(tmp_path):
    prefix = tmp_path / "catalog-brew"
    home = tmp_path / "home"
    keg = prefix / "Cellar/synthesis-console/3.0.1/libexec"
    (keg / "scripts").mkdir(parents=True)
    (keg / "node_modules").mkdir()
    shutil.copyfile(ROOT / "scripts/install-autostart-macos.sh", keg / "scripts/install-autostart-macos.sh")
    stable = prefix / "opt/synthesis-console"
    stable.parent.mkdir()
    stable.symlink_to(keg.parent, target_is_directory=True)
    bun = prefix / "opt/bun/bin/bun"
    executable(bun, 'printf "%s\\n" "$1" >> "$HOME/stable-bun-calls"\n')
    first = tmp_path / "commands"
    first.mkdir()
    home.mkdir()
    executable(first / "bun", 'printf "%s\\n" "$1" >> "$HOME/path-bun-calls"\n')
    executable(first / "uname", 'printf "Darwin\\n"\n')
    executable(first / "launchctl", """
case "$1" in
  print) [ -f "$HOME/loaded" ] && { echo " state = running"; exit 0; }; exit 1 ;;
  bootstrap) : > "$HOME/loaded" ;;
esac
exit 0
""")
    run = subprocess.run(["/bin/bash", str(keg / "scripts/install-autostart-macos.sh")], cwd=home,
                         env={"HOME": str(home), "PATH": str(first) + ":/usr/bin:/bin"},
                         capture_output=True, text=True, timeout=15)
    assert run.returncode == 0, run.stderr
    plist = plistlib.loads((home / "Library/LaunchAgents/org.synthesisengineering.console.plist").read_bytes())
    assert plist["ProgramArguments"] == [str(bun), "run", "scripts/console-cli.ts", "start"]
    assert plist["WorkingDirectory"] == str(stable / "libexec")
    assert (home / "stable-bun-calls").is_file()
    assert not (home / "path-bun-calls").exists()
    assert "BUN_BIN" not in plist["EnvironmentVariables"]


def test_setup_and_distribution_do_not_use_the_retired_launch_files():
    setup = (ROOT / "scripts/setup-slack.ts").read_text()
    installer = (ROOT / "scripts/install-autostart-macos.sh").read_text()
    build = (ROOT / "scripts/build_distribution.py").read_text()
    assert "storeTokenInKeychain" in setup and "updateConsoleYaml" in setup
    assert "install-autostart-macos.sh" in build
    assert "keychain-tokens.txt" not in setup
    assert "PlistBuddy" not in setup and "launchctl" not in setup and "LaunchAgents" not in setup
    assert "launch.sh" not in installer and '"launch.sh"' not in build
    assert not (ROOT / "scripts/launch.sh").exists()
