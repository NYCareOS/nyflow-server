FROM mariadb:10.11
COPY --chmod=0644 sample.sql /sample.sql
COPY --chmod=0644 init.sh /docker-entrypoint-initdb.d/01.sh
