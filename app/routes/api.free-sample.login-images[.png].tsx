import * as fs from "fs";
import * as path from "path";

export const loader = async () => {
  const imagePath = path.resolve(process.cwd(), "public", "login-images.png");
  
  try {
    const file = fs.readFileSync(imagePath);
    return new Response(file, {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=31536000",
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
    });
  } catch (error) {
    return new Response("Not found", { status: 404 });
  }
};
