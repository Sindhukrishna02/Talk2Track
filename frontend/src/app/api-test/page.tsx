"use client";

import { useEffect, useState } from "react";
import { checkBackend } from "@/lib/api";

export default function ApiTestPage() {
  const [result, setResult] = useState("Checking connection...");

  useEffect(() => {
    checkBackend()
      .then((data) => {
        setResult(`Connected successfully! Status: ${data.status}`);
      })
      .catch(() => {
        setResult("Connection failed. Please check the backend server.");
      });
  }, []);

  return (
    <main className="min-h-screen flex items-center justify-center bg-slate-950 text-white">
      <div className="rounded-xl bg-slate-900 p-10 text-center">
        <h1 className="text-3xl font-bold mb-4">Talk2Track API Test</h1>
        <p>{result}</p>
      </div>
    </main>
  );
}