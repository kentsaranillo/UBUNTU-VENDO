"""Administer the isolated preview only. Reads passwords without printing them."""
import argparse
import os
from pathlib import Path
import subprocess
import runpy


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--env-file", required=True)
    parser.add_argument("action", choices=("install", "bootstrap", "refresh", "tests"))
    args = parser.parse_args()
    env_file = Path(args.env_file).resolve()
    values = dict(line.split("=", 1) for line in env_file.read_text(encoding="utf-8").splitlines() if line and not line.startswith("#"))
    if values.get("COMPOSE_PROJECT_NAME") != "kingslink-erpnext-dev" or values.get("SITE_NAME") != "kingslink.localhost":
        raise SystemExit("This utility only operates the named isolated preview.")
    helpers = runpy.run_path(str(Path(__file__).with_name("create-preview.py")))
    helpers["docker_context"]()
    compose = ["docker", "compose", "--project-name", "kingslink-erpnext-dev", "--env-file", str(env_file), "-f", str(Path(__file__).with_name("compose.yaml"))]
    environment = helpers["runtime_environment"](values)
    environment.update(DB_ROOT_PASSWORD=values["DB_PASSWORD"], ADMIN_PASSWORD=values["ERP_ADMIN_PASSWORD"], SITE_NAME=values["SITE_NAME"])
    bind_ip = values.get("BIND_IP", "127.0.0.1")
    if bind_ip == "0.0.0.0": bind_ip = "127.0.0.1"
    environment["ERP_BASE_URL"] = values.get("ERP_BASE_URL", f"http://{bind_ip}:{values.get('ERP_HTTP_PORT', '8088')}")
    if args.action == "install":
        command = '''set -e
if test ! -f "sites/$SITE_NAME/site_config.json"; then
  bench new-site "$SITE_NAME" --db-host db --db-port 3306 --db-root-username root --db-root-password "$DB_ROOT_PASSWORD" --admin-password "$ADMIN_PASSWORD" --mariadb-user-host-login-scope '%'
fi
for app in erpnext hrms nexus_theme kingslink_isp; do
  bench --site "$SITE_NAME" install-app "$app"
done
bench --site "$SITE_NAME" set-config kingslink_isp_preview 1
bench --site "$SITE_NAME" set-config allow_tests true
bench --site "$SITE_NAME" set-config kingslink_isp_test_site 1
bench --site "$SITE_NAME" set-config host_name "$ERP_BASE_URL"
bench --site "$SITE_NAME" set-config developer_mode 0
bench --site "$SITE_NAME" migrate
'''
        subprocess.run(compose + ["exec", "-T", "-e", "DB_ROOT_PASSWORD", "-e", "ADMIN_PASSWORD", "-e", "SITE_NAME", "-e", "ERP_BASE_URL", "backend", "bash", "-lc", command], env=environment, check=True)
    elif args.action == "bootstrap":
        code = Path(__file__).with_name("preview_bootstrap.py").read_text(encoding="utf-8")
        subprocess.run(compose + ["exec", "-T", "backend", "env/bin/python", "-"], env=environment, input=code, text=True, check=True)
        owner_file = env_file.parent / "owner-login.txt"
        owner_file.write_text("URL: " + environment["ERP_BASE_URL"] + "/desk/kingslink-isp/isp-dashboard\nUser: Administrator\nPassword: " + values["ERP_ADMIN_PASSWORD"] + "\n", encoding="utf-8")
        if os.name != "nt": owner_file.chmod(0o600)
    elif args.action == "refresh":
        subprocess.run(compose + ["exec", "-T", "backend", "bench", "--site", values["SITE_NAME"], "clear-cache"], env=environment, check=True)
        # Native ClientCache retains the shared asset map inside each web worker.
        # Clear Redis first, then replace only the development web processes.
        subprocess.run(compose + ["restart", "--timeout", "40", "backend"], env=environment, check=True)
    else:
        for module in ("kingslink_isp.tests.test_flow", "kingslink_isp.tests.test_sweep",
                       "kingslink_isp.tests.test_operations", "kingslink_isp.tests.test_onboarding_operations", "kingslink_isp.tests.test_network_management",
                       "kingslink_isp.tests.test_business", "kingslink_isp.tests.test_payments", "kingslink_isp.tests.test_customer_payments",
                       "kingslink_isp.tests.test_print_formats", "kingslink_isp.tests.test_navigation"):
            subprocess.run(compose + ["exec", "-T", "backend", "bench", "--site", "kingslink.localhost", "run-tests", "--app", "kingslink_isp", "--module", module], env=environment, check=True)


if __name__ == "__main__":
    main()
