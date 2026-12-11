# YuNet Face Detection Model

- **File:** `face_detection_yunet_2023mar.onnx`
- **Source:** OpenCV Zoo (`opencv/opencv_zoo/models/face_detection_yunet/face_detection_yunet_2023mar.onnx`)
- **License:** MIT License
- **Size:** 232,589 bytes (~227 KB)
- **SHA-256:** `8F2383E4DD3CFBB4553EA8718107FC0423210DC964F9F4280604804ED2552FA4`
- **Input:** `float32`, NCHW `[1, 3, H, W]` (dynamic H/W multiples of 32 or fixed 640×640 — verified at runtime via ONNX session metadata), BGR channel order, `[0, 255]` pixel range.
- **Outputs:** 12 tensors across strides 8, 16, 32 (`cls_*`, `obj_*`, `bbox_*`, `kps_*`).
