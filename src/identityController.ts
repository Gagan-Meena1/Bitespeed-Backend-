import { Request, Response } from "express";
import { identifyContact } from "./identityService";
import { IdentifyRequest } from "./types";

export async function identifyController(req: Request, res: Response) {
  try {
    const { email, phoneNumber }: IdentifyRequest = req.body;

    // At least one of email or phoneNumber must be provided
    if (!email && !phoneNumber) {
      return res.status(400).json({
        error: "At least one of email or phoneNumber must be provided",
      });
    }

    const contact = await identifyContact(email, phoneNumber);

    return res.status(200).json({ contact });

  } catch (error) {
    console.error("Error in /identify:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}