# syntax=docker/dockerfile:1
ARG APPS_IMAGE=kingslink/erpnext-apps:16.63.0
FROM ${APPS_IMAGE}
USER root
COPY configure_frontend_proxy.py /tmp/configure_frontend_proxy.py
RUN /home/frappe/frappe-bench/env/bin/python /tmp/configure_frontend_proxy.py
USER frappe
WORKDIR /home/frappe/frappe-bench
COPY --chown=frappe:0 kingslink_isp/ apps/kingslink_isp/
RUN uv pip install --no-cache -e apps/kingslink_isp --python env/bin/python \
    && printf '\n%s\n' kingslink_isp >> sites/apps.txt \
    && bench build --app kingslink_isp
ARG SOURCE_REV=development
LABEL org.opencontainers.image.title="Kingslink ISP ERP" \
      org.opencontainers.image.revision="${SOURCE_REV}" \
      org.opencontainers.image.source="https://github.com/kentsaranillo/UBUNTU-VENDO"
