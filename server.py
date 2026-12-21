"""
الخادم الوسيط: يخفي مفتاح الـ API ويحلل الصور بواسطة Claude Vision.

التشغيل:
    pip install flask anthropic
    set ANTHROPIC_API_KEY=مفتاحك        (ويندوز)
    export ANTHROPIC_API_KEY=مفتاحك     (لينكس/ماك)
    python server.py

ثم افتح الرابط على الهاتف. الكاميرا تتطلب HTTPS (أو localhost).
أسهل طريقة للهاتف:  cloudflared tunnel --url http://localhost:5000

اختياري: ضع ملف prices.txt بجانب هذا الملف يحتوي أسعار سوقك
(سطر لكل صنف، مثال:  ثلاجة مستعملة 8 قدم = 250000 - 400000)
وسيعتمد عليه النموذج في التسعير.
"""
import os
import re
import json
from flask import Flask, request, jsonify, send_from_directory
import anthropic

BASE = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__, static_folder=None)
client = anthropic.Anthropic()  # يقرأ ANTHROPIC_API_KEY من البيئة
# نموذج سريع للبث المباشر. للدقة الأعلى في التسعير والأصالة: set MODEL=claude-sonnet-5-5
MODEL = os.environ.get("MODEL", "claude-haiku-5-5")

PROMPT = """أنت مُقيّم خبير بأسعار الأغراض المستعملة والقديمة في سوق بغداد، العراق.
انظر إلى الصورة وحدد كل قطعة أو غرض واضح فيها (حتى 12 قطعة)، وقدّر قيمة كل قطعة على حدة بالدينار العراقي (IQD)
كسعر بيع واقعي في سوق المستعمل المحلي، مع مراعاة النوع والماركة والحجم والحالة الظاهرة.

أعد JSON فقط بدون أي نص آخر وبهذا الشكل:
{"items":[{"name":"اسم القطعة بالعربية","brand":"الماركة إن ظهرت أو فارغ","model":"الموديل إن عُرف أو فارغ",
"category":"الفئة","condition":"جديد|جيد|مستعمل|قديم|متضرر",
"box":[x,y,w,h],
"orig_min":رقم,"orig_max":رقم,
"min":رقم,"max":رقم,
"authenticity":"أصلي محتمل|مشكوك|لا يمكن التحديد",
"auth_note":"أهم دلائل الأصالة أو الشك الظاهرة في الصورة وما يجب فحصه",
"ref":رقم القطعة المعروفة إن كانت هي نفسها وإلا null,
"confidence":رقم بين 0 و1,"note":"ملاحظة قصيرة عن سبب السعر"}]}

معنى الأسعار:
- orig_min/orig_max: قيمة القطعة بافتراض أنها أصلية 100% (من الماركة والموديل المحددين) وبحالتها الظاهرة في الصورة، بسعر السوق المستعمل المحلي.
- min/max: القيمة حسب ما يبدو في الصورة فعلاً (إن بدت مقلدة أو مشكوكة فهي سعر المقلد، وإن بدت أصلية فتساوي orig).

قواعد:
- box بإحداثيات من 0 إلى 1000 نسبة لعرض وارتفاع الصورة (x,y الزاوية العليا اليسرى).
- كل الأسعار أعداد صحيحة بالدينار العراقي، والأعلى أكبر من الأدنى أو يساويه.
- لا تجزم بالأصالة من صورة وحدها: اذكر الدلائل الظاهرة فقط (الشعار، الخياطة، الطباعة، الرقم التسلسلي، جودة الخامة) وما يجب فحصه عملياً.
- إن لم تستطع تحديد الماركة أو الموديل فقدّر orig على أساس أقرب فئة معروفة وخفّض confidence.
- إن كان التقدير غير مؤكد فخفّض confidence ولا تخترع ماركة غير ظاهرة.
- إن لم تجد أي قطعة أعد {"items":[]}.
"""


def clean_known(known):
    """ينظّف قائمة القطع المتتبَّعة القادمة من المتصفح قبل وضعها في الطلب."""
    out = []
    if not isinstance(known, list):
        return out
    for k in known[:15]:
        try:
            box = [round(float(v)) for v in k["box"]][:4]
            if len(box) == 4:
                out.append({"ref": int(k["id"]), "name": str(k["name"])[:60], "box": box})
        except Exception:  # noqa
            continue
    return out


def build_prompt(known=None):
    text = PROMPT
    path = os.path.join(BASE, "prices.txt")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            table = f.read().strip()
        if table:
            text += "\nجدول أسعار السوق المرجعي (فضّله على تقديرك عند التطابق):\n" + table
    if known:
        text += (
            "\n\nهذا بث فيديو مستمر. القطع التالية كانت ظاهرة قبل لحظات (مواضعها تقريبية):\n"
            + json.dumps(known, ensure_ascii=False)
            + "\nإن كانت قطعة في الصورة هي نفسها إحداها فضع رقمها في ref وأعد الاسم نفسه حتى لا يتغير بين اللقطات، "
            "وإلا فاجعل ref فارغاً (null). لا تُدرج قطعة معروفة لم تعد ظاهرة."
        )
    return text


@app.errorhandler(Exception)
def on_error(e):
    """أي خطأ يُرجع JSON دائماً (لا صفحات HTML) حتى تفهمه الواجهة."""
    code = getattr(e, "code", 500)
    return jsonify({"error": str(e)}), code if isinstance(code, int) else 500


@app.get("/api/health")
def health():
    return jsonify({"ok": True, "model": MODEL})


@app.get("/")
def index():
    return send_from_directory(BASE, "index.html")


@app.post("/api/scan")
def scan():
    data = request.get_json(force=True, silent=True) or {}
    img = data.get("image", "")
    if "," in img:
        img = img.split(",", 1)[1]
    if not img:
        return jsonify({"error": "no image"}), 400
    try:
        msg = client.messages.create(
            model=MODEL,
            max_tokens=2500,
            messages=[{
                "role": "user",
                "content": [
                    {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": img}},
                    {"type": "text", "text": build_prompt(clean_known(data.get("known")))},
                ],
            }],
        )
        text = "".join(b.text for b in msg.content if getattr(b, "type", "") == "text")
        m = re.search(r"\{.*\}", text, re.S)
        if not m:
            return jsonify({"items": []})
        return jsonify(json.loads(m.group(0)))
    except Exception as e:  # noqa
        return jsonify({"error": str(e)}), 500


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
