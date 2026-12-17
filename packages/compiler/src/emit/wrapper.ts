import { composeProject } from "./compose-yaml.js";
import { CONTROL_CLI, type ResolvedFactory } from "@ofsc/shared";

/** Renders the `factory` command wrapper (POSIX sh; needs only Docker on the host). */
export function renderWrapper(f: ResolvedFactory): string {
  return `#!/bin/sh
# Command wrapper for this factory. Needs only Docker.
set -eu
cd "$(dirname "$0")"

usage() {
  cat <<'USAGE'
Usage:
  ./factory up | down
  ./factory submit "<task prompt>"
  ./factory status [<task>]
  ./factory logs <task> [-f]
  ./factory answer <task> "<text>"
  ./factory route <task> <stage>
  ./factory retry <task>
  ./factory cancel <task>
  ./factory delete <task>
USAGE
}

if [ $# -eq 0 ]; then
  usage
  exit 1
fi

cmd="$1"
shift

case "$cmd" in
  up)
    if [ ! -f .env ]; then
      echo "factory: no .env file here. Copy .env.example to .env and fill in every value." >&2
      exit 1
    fi
    docker compose --profile runners build
    # --force-recreate control: a rebuild replaces the files control has bind-mounted, which a plain up would not notice.
    # Naming the service also starts what it depends on, without recreating it.
    if ! docker compose up -d --wait --force-recreate control; then
      echo "factory: the control service did not become healthy. Its last log lines:" >&2
      docker compose logs --tail 30 control >&2 || true
      # Otherwise its restart policy keeps it restarting in the background.
      docker compose stop control >&2 || true
      exit 1
    fi
    ;;
  down)
    # Stop control first so it starts no new sandbox, then remove the sandboxes
    # (created through the Docker socket, so not Compose services), then the project.
    docker compose stop control
    sandboxes=$(docker ps -aq --filter label=ofs.project=${composeProject(f)})
    if [ -n "$sandboxes" ]; then
      # A stop first lets a git command or a session write finish; a failed stop must not prevent the removal.
      # shellcheck disable=SC2086
      docker stop -t 10 $sandboxes || true
      # shellcheck disable=SC2086
      docker rm -f $sandboxes
    fi
    docker compose down
    ;;
  submit|status|logs|answer|route|retry|cancel|delete)
    docker compose exec -T control ${CONTROL_CLI} "$cmd" "$@"
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "factory: unknown command: $cmd" >&2
    usage >&2
    exit 1
    ;;
esac
`;
}
