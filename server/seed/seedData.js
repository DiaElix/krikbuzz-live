
require("dotenv").config();

const mongoose = require("mongoose");
const connectDB = require("../config/db");

const Team = require("../models/Team");
const Player = require("../models/Player");
const Match = require("../models/Match");

const seedData = async () => {
  try {
    // Connect to MongoDB
    await connectDB();

    console.log("Starting database seeding...");
    
        // Clear existing sample data to avoid duplicates
    await Team.deleteMany({});
    await Player.deleteMany({});
    await Match.deleteMany({});

    // Create teams
    const teams = await Team.insertMany([
    {
        name: "India",
        shortName: "IND",
        country: "India",
        logo: "",
    },
    {
        name: "Australia",
        shortName: "AUS",
        country: "Australia",
        logo: "",
    },
    ]);

    console.log("Teams created successfully!");



    // Get team IDs
    const india = teams.find((team) => team.shortName === "IND");
    const australia = teams.find((team) => team.shortName === "AUS");

    // Create players
    await Player.insertMany([
    // India
    {
        name: "Rohit Sharma",
        role: "Batsman",
        battingStyle: "Right-handed",
        team: india._id,
    },
    {
        name: "Virat Kohli",
        role: "Batsman",
        battingStyle: "Right-handed",
        team: india._id,
    },
    {
        name: "Jasprit Bumrah",
        role: "Bowler",
        battingStyle: "Right-handed",
        bowlingStyle: "Right-arm fast",
        team: india._id,
    },
    {
        name: "Hardik Pandya",
        role: "All-rounder",
        battingStyle: "Right-handed",
        bowlingStyle: "Right-arm medium-fast",
        team: india._id,
    },
    {
        name: "KL Rahul",
        role: "Wicketkeeper",
        battingStyle: "Right-handed",
        team: india._id,
    },

    // Australia
    {
        name: "David Warner",
        role: "Batsman",
        battingStyle: "Left-handed",
        team: australia._id,
    },
    {
        name: "Steve Smith",
        role: "Batsman",
        battingStyle: "Right-handed",
        team: australia._id,
    },
    {
        name: "Pat Cummins",
        role: "Bowler",
        battingStyle: "Right-handed",
        bowlingStyle: "Right-arm fast",
        team: australia._id,
    },
    {
        name: "Glenn Maxwell",
        role: "All-rounder",
        battingStyle: "Right-handed",
        bowlingStyle: "Right-arm off-break",
        team: australia._id,
    },
    {
        name: "Alex Carey",
        role: "Wicketkeeper",
        battingStyle: "Left-handed",
        team: australia._id,
    },
    ]);

    console.log("Players created successfully!");


    // Create a sample match
    const match = await Match.create({
    team1: india._id,
    team2: australia._id,
    format: "T20",
    venue: "Melbourne Cricket Ground",
    startTime: new Date("2026-12-25T14:00:00Z"),
    status: "upcoming",
    });

    console.log("Sample match created successfully!");
    console.log("Match ID:", match._id);


    } catch (error) {
        console.error("Seeding failed:", error.message);
    } finally {
        await mongoose.connection.close();
        console.log("Database connection closed.");
    }
    };

seedData();
