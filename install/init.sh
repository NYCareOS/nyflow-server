# Sourced by the MariaDB entrypoint only on an empty demo volume.
(
  set -eu
  case "$READ_PASS$SCAN_PASS" in *[!a-f0-9]*) exit 1;; esac
  export MYSQL_PWD="$MARIADB_ROOT_PASSWORD"
  mariadb -uroot synthetic < /sample.sql
  mariadb -uroot synthetic <<SQL
CREATE USER 'reader'@'%' IDENTIFIED BY '$READ_PASS';
CREATE USER 'scanro'@'%' IDENTIFIED BY '$SCAN_PASS';
GRANT SELECT ON synthetic.* TO 'reader'@'%';
GRANT SELECT ON synthetic.ovst TO 'scanro'@'%';
GRANT SELECT ON synthetic.prsc TO 'scanro'@'%';
GRANT SELECT ON synthetic.prscpoint TO 'scanro'@'%';
SQL
)
