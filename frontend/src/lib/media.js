import { API_BASE_URL } from "./api";

export function resolveProductImageUrl(value) {
  if (!value || typeof value !== "string") return "";
  if (value.startsWith("data:image/") || value.startsWith("blob:")) return value;
  try {
    const url = new URL(value, `${API_BASE_URL}/`);
    if (!["http:", "https:"].includes(url.protocol)) return "";
    // Product media belongs to the configured backend, including older saved URLs.
    const productPath = url.pathname.match(/\/(?:product-image|product_images)\/(.+)$/);
    return productPath ? `${API_BASE_URL}/product-image/${productPath[1]}` : url.href;
  } catch { return ""; }
}
