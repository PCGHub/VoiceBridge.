"""Run an authorized Preview check and deliver its administrative result."""
import json
import os
import smtplib
import ssl
from email.message import EmailMessage
from urllib.request import HTTPRedirectHandler, Request, build_opener

PREVIEW = "https://pcgh-voicebridge-v2-19uit4te3-pcgrowthhub-2263s-projects.vercel.app"
MAILBOX = "victor@pcgh.online"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def check_maintenance(cron_secret, opener):
    request = Request(PREVIEW + "/api/maintenance",
                      headers={"Authorization": "Bearer " + cron_secret})
    with opener.open(request, timeout=29) as response:
        return response.status == 200 and json.load(response) == {"status": "ok"}


def run(env, opener=None, smtp_factory=smtplib.SMTP_SSL):
    cron = env.get("VOICEBRIDGE_PREVIEW_CRON_SECRET", "")
    smtp_password = env.get("VOICEBRIDGE_ADMIN_SMTP_PASSWORD", "")
    if len(cron) < 32 or not smtp_password:
        print("Preview operations blocked: required credential configuration is incomplete.")
        return 2

    try:
        healthy = check_maintenance(cron, opener or build_opener(NoRedirect()))
    except Exception:
        healthy = False
    print("Preview maintenance accepted." if healthy else "Preview maintenance check failed.")

    message = EmailMessage()
    message["From"] = MAILBOX
    message["To"] = MAILBOX
    message["Subject"] = "[VoiceBridge Preview] Maintenance " + ("completed" if healthy else "check failed")
    message.set_content("VoiceBridge powered by NetBridge Preview maintenance " +
                        ("returned success." if healthy else "did not return the expected success response."))
    try:
        with smtp_factory("smtp.hostinger.com", 465, context=ssl.create_default_context(), timeout=10) as smtp:
            smtp.login(MAILBOX, smtp_password)
            if smtp.send_message(message):
                raise RuntimeError("Recipient rejected")
    except Exception:
        print("Administrative alert SMTP delivery was not accepted.")
        return 1
    print("Administrative alert accepted by SMTP. Inbox receipt must be checked separately.")
    return 0 if healthy else 1


if __name__ == "__main__":
    raise SystemExit(run(os.environ))
