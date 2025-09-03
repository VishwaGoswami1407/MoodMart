const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const jwt = require("jsonwebtoken");
const { Cart } = require("../model/Cart");
const { User } = require("../model/User");
const { Product } = require("../model/Product");
const sendEmail = require("../utils/userEmail");

const cart = async (req, res) => {
  try {
    const { token } = req.headers;
    const decodedtoken = jwt.verify(token, "supersecret");
    const user = await User.findOne({ email: decodedtoken.email }).populate({
      path: "cart",
      populate: {
        path: "products.product",
        model: "Product",
      },
    });

    if (!user) return res.status(400).json({ message: "User not found" });

    res.status(200).json({ cart: user.cart });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Error fetching cart" });
  }
};

const addCart = async (req, res) => {
  try {
    const { quantity, productId } = req.body.products[0];
    if (!quantity || !productId)
      return res.status(400).json({ message: "Some fields are missing" });

    const { token } = req.headers;
    const decodedToken = jwt.verify(token, "supersecret");
    const user = await User.findOne({ email: decodedToken.email });

    if (!user) return res.status(401).json({ message: "Invalid Credentials" });

    const product = await Product.findById(productId);
    if (!product) return res.status(404).json({ message: "Product not found" });

    if (product.stock < quantity)
      return res
        .status(400)
        .json({ message: "Out of Stock or insufficient quantity" });

    let cart;
    if (user.cart) {
      cart = await Cart.findById(user.cart);
      if (!cart) {
        cart = await Cart.create({
          products: [{ product: productId, quantity }],
          total: product.price * quantity,
        });
        user.cart = cart._id;
        await user.save();
      } else {
        const exists = cart.products.some(
          (p) => p.product.toString() === productId.toString()
        );
        if (exists) return res.status(409).json({ message: "Go to Cart" });

        cart.products.push({ product: productId, quantity });
        cart.total += product.price * quantity;
        await cart.save();
      }
    } else {
      cart = await Cart.create({
        products: [{ product: productId, quantity }],
        total: product.price * quantity,
      });
      user.cart = cart._id;
      await user.save();
    }

    product.stock -= quantity;
    await product.save();

    res.status(200).json({ message: "Product added to cart" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const updateCart = async (req, res) => {
  try {
    const { productId, action } = req.body;
    const { token } = req.headers;

    const decodedToken = jwt.verify(token, "supersecret");
    const user = await User.findOne({ email: decodedToken.email }).populate({
      path: "cart",
      populate: {
        path: "products.product",
        model: "Product",
      },
    });

    if (!user || !user.cart)
      return res.status(404).json({ message: "Cart not found" });

    const cart = user.cart;

    const item = cart.products.find(
      (p) => p.product && p.product._id.toString() === productId
    );

    if (!item)
      return res.status(404).json({ message: "Product not found in cart" });

    const product = await Product.findById(productId);
    if (!product) return res.status(404).json({ message: "Product not found" });

    const price = product.price;

    if (action === "increase") {
      if (product.stock < 1)
        return res.status(400).json({ message: "Out of stock" });

      item.quantity += 1;
      cart.total += price;
      product.stock -= 1;
    } else if (action === "decrease") {
      if (item.quantity > 1) {
        item.quantity -= 1;
        cart.total -= price;
        product.stock += 1;
      } else {
        cart.total -= price;
        cart.products = cart.products.filter(
          (p) => p.product && p.product._id.toString() !== productId
        );
        product.stock += 1;
      }
    } else if (action === "remove") {
      cart.total -= price * item.quantity;
      cart.products = cart.products.filter(
        (p) => p.product && p.product._id.toString() !== productId
      );
      product.stock += item.quantity;
    } else {
      return res.status(400).json({ message: "Invalid action" });
    }

    await product.save();
    await cart.save();

    res.status(200).json({ message: "Cart updated", cart });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const payment = async (req, res) => {
  try {
    const { token } = req.headers;
    const decodedToken = jwt.verify(token, "supersecret");

    const user = await User.findOne({ email: decodedToken.email }).populate({
      path: "cart",
      populate: {
        path: "products.product",
        model: "Product",
      },
    });

    if (!user || !user.cart || user.cart.products.length === 0) {
      return res.status(404).json({ message: "User or cart not found" });
    }

    const lineItems = user.cart.products
      .filter((item) => item.product) // skip null products
      .map((item) => ({
        price_data: {
          currency: "inr",
          product_data: {
            name: item.product.name || "Unknown Product",
          },
          unit_amount: item.product.price * 100,
        },
        quantity: item.quantity,
      }));

    const curentUrl = process.env.CLIENT_URL;

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: lineItems,
      mode: "payment",
      success_url: `${curentUrl}/success`,
      cancel_url: `${curentUrl}/cancel`,
    });

    await sendEmail(
      user.email,
      user.cart.products
        .filter((item) => item.product)
        .map((item) => ({
          name: item.product.name || "Unknown",
          price: item.product.price,
        }))
    );

    user.cart.products = [];
    user.cart.total = 0;
    await user.cart.save();
    await user.save();

    res.status(200).json({
      message: "Payment URL generated",
      url: session.url,
    });
  } catch (error) {
    console.error("Payment Error:", error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

const updateQuantity = async (req, res) => {
  try {
    const { productId, quantity } = req.body;
    const { token } = req.headers;

    if (!productId || typeof quantity !== "number")
      return res
        .status(400)
        .json({ message: "productId and quantity are required" });

    if (quantity < 0)
      return res.status(400).json({ message: "Quantity must be >= 0" });

    const decodedToken = jwt.verify(token, "supersecret");

    const user = await User.findOne({ email: decodedToken.email }).populate({
      path: "cart",
      populate: { path: "products.product", model: "Product" },
    });

    if (!user || !user.cart)
      return res.status(404).json({ message: "Cart not found" });

    const cart = user.cart;
    const item = cart.products.find(
      (p) => p.product && p.product._id.toString() === productId
    );

    if (!item) return res.status(404).json({ message: "Product not in cart" });

    const product = await Product.findById(productId);
    if (!product) return res.status(404).json({ message: "Product not found" });

    const oldQty = item.quantity;
    const diff = quantity - oldQty;

    if (diff > 0 && product.stock < diff)
      return res.status(400).json({ message: "Not enough stock" });

    product.stock -= diff;
    item.quantity = quantity;
    cart.total += diff * product.price;

    if (item.quantity === 0) {
      cart.products = cart.products.filter(
        (p) => p.product && p.product._id.toString() !== productId
      );
    }

    await product.save();
    await cart.save();

    res.status(200).json({ message: "Quantity updated", cart });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Internal Server Error" });
  }
};

module.exports = {
  cart,
  addCart,
  updateCart,
  updateQuantity,
  payment,
};
