ADROOVE VOICE SERVICE (a second, separate Render service)

Render settings (New + > Web Service > same GitHub repo):
  Name:            noveda-voice
  Root Directory:  voice-service
  Runtime:         Python 3
  Build Command:   pip install -r requirements.txt && bash build.sh
  Start Command:   gunicorn app:app --workers 1 --threads 2 --timeout 120 --bind 0.0.0.0:$PORT
  Instance type:   Free
  Environment:     PYTHON_VERSION = 3.11.9
                   VOICE_KEY      = (any long random password you make up; do not share it)
Then, on your MAIN Render service, add:
  VOICE_SERVICE_URL = https://noveda-voice.onrender.com   (your new service's address, no slash at the end)
  VOICE_KEY         = (the same password)
