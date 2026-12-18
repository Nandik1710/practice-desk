"""Bounded local scan preparation. Runs as a child without application credentials."""
import base64
import json
import math
import os
import re
import subprocess
import sys
import time
from io import BytesIO

import cv2
import numpy as np
import pypdfium2 as pdfium
from PIL import Image, ImageOps

cv2.setNumThreads(1)
MAX_PIXELS = 4_000_000
MAX_SOURCE = 20_000_000


def homogeneous(affine):
    return np.vstack([affine, [0., 0., 1.]])


def orientation(code, w, h):
    # Edge coordinates, before resampling. PIL handles all eight EXIF cases.
    transforms = {
        1: [[1,0,0],[0,1,0]], 2: [[-1,0,w],[0,1,0]],
        3: [[-1,0,w],[0,-1,h]], 4: [[1,0,0],[0,-1,h]],
        5: [[0,1,0],[1,0,0]], 6: [[0,-1,h],[1,0,0]],
        7: [[0,-1,h],[-1,0,w]], 8: [[0,1,0],[-1,0,w]],
    }
    return homogeneous(transforms.get(code, transforms[1]))


def decode(data, index, width, height):
    transform = np.eye(3)
    if data.startswith(b"%PDF-"):
        with pdfium.PdfDocument(data) as pdf:
            page = pdf[index]
            try:
                scale = min(3.5, math.sqrt(MAX_PIXELS / (width * height)), 4096 / max(width, height))
                image = page.render(scale=scale).to_pil().convert("RGB")
            finally:
                page.close()
    else:
        with Image.open(BytesIO(data)) as src:
            if src.width * src.height > MAX_SOURCE or src.format not in ("JPEG", "PNG"):
                raise ValueError("Image exceeds supported bounds")
            transform = orientation(src.getexif().get(274, 1), width, height)
            image = ImageOps.exif_transpose(src)
            width, height = image.size
    scale = min(1., math.sqrt(MAX_PIXELS / (image.width * image.height)), 4096/max(image.size))
    image.thumbnail((max(1, int(image.width*scale)), max(1, int(image.height*scale))),
                    Image.Resampling.LANCZOS)
    if image.mode in ("RGBA", "LA") or "transparency" in image.info:
        rgba = image.convert("RGBA")
        image = Image.alpha_composite(Image.new("RGBA", image.size, "white"), rgba)
    matrix = np.diag([image.width/width, image.height/height, 1.]) @ transform
    return np.asarray(image.convert("RGB")), matrix


def tesseract(image, mode, deadline, osd=False):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise subprocess.TimeoutExpired("tesseract", 30)
    args = ["tesseract", "stdin", "stdout", "--dpi", "240", "--psm", str(mode),
            "-l", "osd" if osd else "eng"]
    if not osd:
        args.append("tsv")
    proc = subprocess.run(args, input=cv2.imencode(".png", image)[1].tobytes(),
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=min(remaining, 45), env={**os.environ, "OMP_THREAD_LIMIT": "1"})
    text = proc.stdout.decode("utf-8", "replace")
    if osd:
        return text
    if proc.returncode:
        return []
    result = []
    for line in text.splitlines()[1:]:
        cols = line.split("\t", 11)
        if len(cols) != 12 or cols[0] != "5" or not cols[-1].strip():
            continue
        x, y, w, h = map(int, cols[6:10])
        if w and h and len(cols[11]) <= 300:
            result.append([cols[11].strip(), x, y, x+w, y+h, float(cols[10])])
    return result


def direction(gray, deadline):
    if gray.std() < 3:
        return 0
    info = tesseract(gray, 0, deadline, osd=True)
    rotate = re.search(r"Rotate: (\d+)", info)
    certainty = re.search(r"Orientation confidence: ([\d.]+)", info)
    if rotate and certainty and float(certainty[1]) >= 5:
        return (int(rotate[1]) // 90) % 4
    scale = min(1, 1150/max(gray.shape))
    small = cv2.resize(gray, None, fx=scale, fy=scale)
    scores = []
    for k in range(4):
        found = tesseract(np.rot90(small, -k), 6, deadline)
        scores.append(sum(min(len(w[0]), 12) * max(w[5]-45, 0)
                          for w in found if any(c.isalnum() for c in w[0])))
    return int(np.argmax(scores))


def prepare(rgb, transform, deadline):
    # Reserve time for actual text recognition on throttled CPUs. Keep the
    # original coordinate system if orientation is inconclusive.
    try:
        k = direction(cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY), min(deadline, time.monotonic()+24))
    except subprocess.TimeoutExpired:
        k = 0
    h, w = rgb.shape[:2]
    transform = orientation((1, 6, 3, 8)[k], w, h) @ transform
    rgb = np.ascontiguousarray(np.rot90(rgb, -k))
    h, w = rgb.shape[:2]
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    lines = cv2.HoughLinesP(cv2.Canny(gray, 45, 130), 1, np.pi/1800,
                            60, minLineLength=max(40, w//5), maxLineGap=12)
    slopes = []
    if lines is not None:
        for x,y,r,b in lines[:,0]:
            if r != x and abs((b-y)/(r-x)) < .14:
                slopes.append(math.degrees(math.atan((b-y)/(r-x))))
    angle = float(np.median(slopes)) if len(slopes) >= 2 else 0.
    if abs(angle) >= .12:
        correction = cv2.getRotationMatrix2D((w/2, h/2), angle, 1)
        rgb = cv2.warpAffine(rgb, correction, (w,h), borderValue=(255,255,255))
        transform = homogeneous(correction) @ transform
    return rgb, np.linalg.inv(transform), k*90, angle


def masks(rgb):
    # Suppress coloured pen strokes in the printed copy only. Keep the colour original.
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    red, green, blue = cv2.split(rgb)
    ink = ((cv2.subtract(blue, red) > 34) & (blue > 102) & (red < 210) &
           (cv2.subtract(blue, green) > 12)).astype("uint8")*255
    # Avoid confusing solid coloured banners with handwriting.
    solid = cv2.morphologyEx(ink,cv2.MORPH_OPEN,np.ones((12,12),np.uint8))
    ink[solid > 0] = 0
    print_copy = gray.copy()
    print_copy[cv2.dilate(ink, np.ones((3,3), np.uint8)) > 0] = 255
    dark = np.mean(print_copy < 110, axis=1) > .43
    print_copy[dark] = 255 - print_copy[dark]
    # Remove sparse isolated speckles, preserving decimal points.
    median = cv2.medianBlur(print_copy, 3)
    spikes = cv2.absdiff(median,print_copy) > 135
    if spikes.mean() > .004:
        print_copy[spikes] = median[spikes]
    _, binary = cv2.threshold(print_copy,0,255,cv2.THRESH_BINARY+cv2.THRESH_OTSU)
    return print_copy, binary, ink


def reread_ids(words, gray, deadline):
    """Verify ambiguous numeric state prefixes in labelled GSTINs using two scales."""
    corrections = {}
    for i, (raw,x,y,r,b,_) in enumerate(words):
        if len(corrections) >= 4 or time.monotonic() >= deadline-2:
            break
        if not re.fullmatch(r"[A-Z0-9]{2,3}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]", raw) or raw[:2].isdigit():
            continue
        if not any("GSTIN" in w[0].upper() for w in words[max(0,i-4):i]):
            continue
        crop = gray[max(0,y-5):b+5,max(0,x-4):x+round((r-x)*2/15)]
        if not crop.size or crop.size > 100000:
            continue
        readings = []
        for k in (2,3):
            image = cv2.resize(crop,None,fx=k,fy=k,interpolation=cv2.INTER_CUBIC)
            try:
                p = subprocess.run(["tesseract","stdin","stdout","--psm","7","-c",
                                    "tessedit_char_whitelist=0123456789"],
                                   input=cv2.imencode(".png",image)[1].tobytes(),capture_output=True,
                                   timeout=max(.1,min(1,deadline-time.monotonic())))
            except subprocess.TimeoutExpired:
                return corrections
            readings.append(p.stdout.decode("ascii","ignore").strip())
        if readings[0] == readings[1] and re.fullmatch(r"\d{2}",readings[0]):
            new = readings[0]+raw[-13:]
            corrections[new] = raw
            words[i][0] = new
    return corrections


def inspect(data, index, width, height, allow_image):
    rgb, matrix = decode(data, index, width, height)
    if np.ptp(rgb) < 3:
        return {"problem": "blank"}
    deadline = time.monotonic()+85
    rgb, inverse, rotation, skew = prepare(rgb, matrix, deadline)
    gray, binary, ink = masks(rgb)
    h,w = gray.shape
    candidates = []
    for image, mode in ((gray,6),(binary,6),(gray,11)):
        if candidates and time.monotonic() > deadline-5:
            break
        try:
            words = tesseract(image, mode, deadline)
        except subprocess.TimeoutExpired:
            # With consent, still supply the corrected image to vision when
            # even the first local text pass times out.
            if candidates or allow_image:
                break
            raise
        if words:
            candidates.append(words)
        if len(candidates) == 2 and len(words) >= 25:
            break
    words = max(candidates, key=lambda rows: sum(max(0,t[5]-35)*min(len(t[0]),12)
                for t in rows), default=[])
    if len(words) > 8000:
        raise ValueError("Too many words")
    mask = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((max(3,h//140),max(9,w//30)),np.uint8))
    regions = []
    for c in cv2.findContours(mask,cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)[0]:
        x,y,a,b = cv2.boundingRect(c)
        if a > w*.025 and b > 5 and a*b < w*h*.65:
            regions.append([x,y,x+a,y+b])
    image = None
    if allow_image:
        encoded = cv2.imencode(".jpg", cv2.cvtColor(rgb,cv2.COLOR_RGB2BGR),
                              [cv2.IMWRITE_JPEG_QUALITY, 90])[1]
        if encoded.size <= 4_500_000:
            image = base64.b64encode(encoded).decode()
    return dict(words=words, corrections=reread_ids(words,gray,deadline),
                width=w, height=h, inverse=inverse.tolist(), rotation=rotation,
                skew=skew, ink=sorted(regions,key=lambda r:r[1])[:100], image=image)


if __name__ == "__main__":
    if sys.platform.startswith("linux"):
        import resource
        resource.setrlimit(resource.RLIMIT_AS, (1200 << 20, 1200 << 20))
    try:
        result = inspect(sys.stdin.buffer.read(), int(sys.argv[1]), float(sys.argv[2]),
                         float(sys.argv[3]), sys.argv[4] == "1")
    except subprocess.TimeoutExpired:
        result = {"problem": "timeout"}
    except (OSError, ValueError, cv2.error, pdfium.PdfiumError):
        result = {"problem": "decode"}
    print(json.dumps(result, allow_nan=False))
