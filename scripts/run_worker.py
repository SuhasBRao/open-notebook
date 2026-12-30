import sys

sys.argv = ["w", "--import-modules", "commands", "--max-tasks", "2"]
from surreal_commands.cli.worker import main

main()
