/** A photo's bytes as base64 (the tablet photo actions' `data`: product photos, SH3-23; pet photos, PE3-8). */
export const base64Of = (file: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => {
    const url = String(reader.result);
    resolve(url.slice(url.indexOf(',') + 1));
  };
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});
