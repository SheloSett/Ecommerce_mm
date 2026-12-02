import { useEffect, useState } from "react";

export default function useImagePreviews(files) {
  const [previews, setPreviews] = useState([]);
  useEffect(() => {
    const images = files.map((file) => ({ name: file.name, url: URL.createObjectURL(file) }));
    setPreviews(images);
    return () => images.forEach((image) => URL.revokeObjectURL(image.url));
  }, [files]);
  return previews;
}
