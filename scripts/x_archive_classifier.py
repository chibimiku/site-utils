"""Classify locally saved media with the NSFWJS-compatible ONNX model."""

import math

MAX_VIDEO_SAMPLES = 96
SAMPLE_INTERVAL_SECONDS = 3


def video_sample_indices(frame_count, fps):
    if frame_count < 1:
        return ()
    fps = fps if math.isfinite(fps) and fps > 0 else 24
    intervals = math.ceil((frame_count - 1) / fps / SAMPLE_INTERVAL_SECONDS)
    samples = min(frame_count, MAX_VIDEO_SAMPLES, max(16, intervals + 1))
    if samples == 1:
        return (0,)
    return tuple(i * (frame_count - 1) // (samples - 1) for i in range(samples))


class MediaClassifier:
    def __init__(self, model):
        import cv2
        import numpy as np
        import onnxruntime

        self.cv2 = cv2
        self.np = np
        options = onnxruntime.SessionOptions()
        options.intra_op_num_threads = 2
        self.session = onnxruntime.InferenceSession(str(model), sess_options=options,
                                                    providers=["CPUExecutionProvider"])
        self.input = self.session.get_inputs()[0]
        if self.input.shape[-3:] != [224, 224, 3]:
            raise ValueError("图像模型输入尺寸不符")

    def frames(self, path, kind):
        cv = self.cv2
        if kind != "video":
            image = cv.imdecode(self.np.fromfile(path, dtype=self.np.uint8), cv.IMREAD_COLOR)
            if image is not None:
                yield image
            return
        video = cv.VideoCapture(str(path))
        try:
            count = video.get(cv.CAP_PROP_FRAME_COUNT)
            fps = video.get(cv.CAP_PROP_FPS)
            if not math.isfinite(count) or count < 1:
                fps = fps if math.isfinite(fps) and fps > 0 else 24
                step = max(1, round(fps * SAMPLE_INTERVAL_SECONDS))
                for i in range(MAX_VIDEO_SAMPLES):
                    ok, image = video.read()
                    if not ok:
                        break
                    yield image
                    if i < MAX_VIDEO_SAMPLES - 1:
                        for _ in range(step - 1):
                            if not video.grab():
                                return
                return
            next_frame = 0
            for frame in video_sample_indices(int(count), fps):
                if frame != next_frame and not video.set(cv.CAP_PROP_POS_FRAMES, frame):
                    continue
                ok, image = video.read()
                next_frame = frame + 1
                if ok:
                    yield image
        finally:
            video.release()

    def score(self, path, kind):
        adult = suggestive = drawing = 0.0
        sampled = 0
        for image in self.frames(path, kind):
            resized = self.cv2.resize(image, (224, 224), interpolation=self.cv2.INTER_NEAREST_EXACT)
            rgb = self.cv2.cvtColor(resized, self.cv2.COLOR_BGR2RGB)
            pixels = (rgb.astype(self.np.float32) / 255)[None, ...]
            scores = self.session.run(None, {self.input.name: pixels})[0].reshape(-1)
            if scores.size != 5 or not self.np.isfinite(scores).all():
                raise ValueError("图像模型输出无效")
            illustration, explicit_art, _, explicit_photo, sexy = map(float, scores)
            explicit = explicit_art + explicit_photo
            adult = max(adult, explicit)
            suggestive = max(suggestive, explicit + sexy)
            drawing = max(drawing, illustration + explicit_art)
            sampled += 1
        if not sampled:
            raise ValueError("无法解码媒体")
        return adult, suggestive, drawing, sampled
