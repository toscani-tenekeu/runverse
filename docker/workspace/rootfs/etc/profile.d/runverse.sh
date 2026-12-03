# Runverse workspace environment.
# Connection settings for the workspace's databases (DB_HOST, DATABASE_URL, ...).
if [ -f /workspace/.runverse/env.sh ]; then set -a; . /workspace/.runverse/env.sh; set +a; fi
# Python projects: use the project's virtualenv when there is one.
if [ -z "$VIRTUAL_ENV" ] && [ -f /workspace/.venv/bin/activate ]; then . /workspace/.venv/bin/activate; fi
export HISTFILE="$HOME/.bash_history" HISTSIZE=5000
