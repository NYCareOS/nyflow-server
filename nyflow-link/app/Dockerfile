FROM python:3.12-slim

WORKDIR /srv/app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py db.py er_beds.py er_period.py hiwin.py linkauth.py origin_api.py staff.py triage.html cards.html summary.html staff.html presence.js staff.js hiwin.js ./

EXPOSE 8787
ENTRYPOINT ["python", "-u", "server.py"]
